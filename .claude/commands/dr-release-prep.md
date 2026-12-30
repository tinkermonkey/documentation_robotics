---
description: Prepare a CLI release (and a spec release when the spec changed) on a release branch, up to a release PR that is ready to merge. Tagging, which publishes to npm, stays a separate step the maintainer confirms.
argument-hint: "<cli-version> [--spec-version <version>]"
---

# Prepare a DR release

Prepares a release of the TypeScript CLI (`@documentation-robotics/cli`), and of the spec when spec
sources changed. It works on a `release/` branch and stops at an open PR that is ready to merge. Tagging
comes after the PR merges, and pushing a `cli-v*` tag **is** the npm publish.

Arguments: `$ARGUMENTS`

- `<cli-version>`: the new CLI version, e.g. `0.4.0`. Required.
- `--spec-version <v>`: the new spec version. Give it only when spec sources changed since the last
  `spec-v*` tag (step 2 checks).

## Where versions live

`npx tsx scripts/release-versions.ts` checks all of these and reports what is stale. `--set` writes
the hand-edited ones.

| Location                                                                                | Kind                                                                                  |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `cli/package.json`, `cli/package-lock.json`                                             | `--set` (runs `npm version <v> --no-git-tag-version`); esbuild injects `CLI_VERSION`  |
| `integrations/claude_code/.claude-plugin/plugin.json` `version`                         | `--set`; same as the CLI version. The plugin runs the `dr` on PATH                    |
| README badges, CLAUDE.md "Current Versions"                                             | `--set`                                                                               |
| `spec/VERSION`                                                                          | `--set`                                                                               |
| `cli-validation/test-project/baseline/.../manifest.yaml` `spec_version`                 | `--set`                                                                               |
| `spec/dist/**` `specVersion`                                                            | generated: `npm run build:spec` at the root                                           |
| `cli/src/schemas/bundled/**`, `BUNDLED_SPEC_VERSION` in `cli/src/utils/spec-version.ts` | generated: `npm run build` in `cli/` (`scripts/sync-spec-schemas.sh`)                 |
| `cli/src/core/migration-registry.ts` latest `toVersion`                                 | by hand, on a spec bump                                                               |
| `cli/CHANGELOG.md`, `spec/CHANGELOG.md` sections                                        | by hand                                                                               |
| `documentation-robotics/model/manifest.yaml` `spec_version`                             | checked, never edited: `dr upgrade` moves it (step 5a)                                |
| the viewer repo's `documentation-robotics/model/manifest.yaml` `spec_version`           | checked with `--remote`, read with `gh api`; its own repo's PR brings it up (step 5a) |
| the overview site (`site/index.html`)                                                   | never written: placeholders the Pages deploy fills from the published releases        |

## Steps

### 1. Start clean

```bash
git checkout main && git pull --ff-only
git status --porcelain            # must be empty
git checkout -b release/cli-<cli-version>[-spec-<spec-version>]
```

Stop if the tree is dirty or main is behind origin.

In a fresh worktree, run `npm ci` at the repo root, in `cli/` and in `cli-validation/test-suite` first; the preflight needs all three, and `npm run test:fs-compatibility` stops without the last. The preflight agent checks them first (`node scripts/preflight-deps.mjs`) and, if one is missing, returns SETUP NEEDED with the commands instead of a BLOCKED report. It never installs; run what it names and run it again.

### 2. Decide the versions

```bash
PREV_CLI=$(git describe --tags --match 'cli-v*' --abbrev=0)
PREV_SPEC=$(git describe --tags --match 'spec-v*' --abbrev=0)
git log --oneline --first-parent "$PREV_CLI"..HEAD          # what the CLI release contains
git diff --stat "$PREV_SPEC"..HEAD -- spec/schemas spec/layers   # did the spec change?
```

- **CLI:** any change to a command, MCP tool, file format or default behaviour is at least a minor
  bump while the CLI is 0.x. A fix-only release is a patch.
- **Spec:** if `spec/schemas` or `spec/layers` changed and no `--spec-version` was given, work it out: a new
  or changed type or relationship is a minor bump while the spec is 0.x, a wording fix a patch. If the spec didn't change, there is no spec bump and no spec tag.
- The versions given as arguments are the decision. When one is missing, or is smaller than these rules
  allow, use the one the rules give and say why in the PR. Don't stop to ask.

### 3. Check the tags are free

```bash
npx tsx scripts/release-versions.ts --cli <cli-version> [--spec <spec-version>] --remote
```

At this point the version rows fail, and so do the two `DR model` and `viewer model` rows when the models are
still on the previous release; that is expected, and step 5a is where they have to pass. Look at the `origin tag`
and `npm` rows:

- If `cli-v<cli-version>` already exists on origin, stop. Show the maintainer what it points at
  (`git ls-remote --tags origin cli-v<v>` and `git log -1 <sha>`). A stale tag from an earlier
  attempt blocked the 0.3.0 release. Never delete or move a tag without the maintainer's OK.
- The new CLI version must be newer than the one published on npm.

### 4. Write the versions

```bash
npx tsx scripts/release-versions.ts --set --cli <cli-version> [--spec <spec-version>]
```

### 5. Spec bump only: migration and generated files

- **Migration entry.** Add a `fromVersion: <previous spec>`, `toVersion: <new spec>` entry to
  `cli/src/core/migration-registry.ts`. Follow the existing entries:
  - Call `applyCatalogMigrations(model)` when relationship types or predicates were retired or
    renamed.
  - Otherwise the step only stamps the version: mark it `stampsOnly: true`. Without the flag,
    `project_status` and `project_upgrade` call the migration `model` instead of `manifest-only`
    (#1435).
  - If a development CLI already stamped real models with the new version, they will skip this step.
    In that case, make the step safe to run again (0.11.0 re-ran the catalog migration for exactly
    this reason).
- **Rewrite table.** In `cli/`, regenerate the relationship rewrite table if a new `applied-*.json`
  record landed: `bun scripts/generate-relationship-migration.ts`, then confirm it with `--check`.
- **Spec catalog history.** After `spec/VERSION` moves to the new version, regenerate the table the
  declared-spec check reads (#1411), in `cli/`: `bun scripts/generate-spec-catalog-history.ts`,
  then confirm it with `--check`. It adds the previous version's released catalog. The
  `declared-spec.test.ts` unit test fails until it is regenerated.
- **Upgrade tests.** Update the expected latest version in
  `cli/tests/integration/upgrade-command.test.ts` (search for the previous spec version).
- **Rebuild.** Run `npm run build:spec` at the root, then `npm run build` in `cli/`.

### 5a. Every release: the DR models are on the release's spec (#2229)

Release prep never edits versions by hand, so a model left on the previous spec is only noticed after the
release (as with #1597). Check both models now, with the versions written (step 4) and the build current:

```bash
(cd cli && npm run build)
npx tsx scripts/release-versions.ts --cli <cli-version> [--spec <spec-version>] --remote
```

Read the `DR model` and `viewer model` rows. `DR model` is this repo's
`documentation-robotics/model/manifest.yaml`; `viewer model` is the viewer repo's, read with `gh api`, so no
sibling clone is needed. Each row names the manifest, its `spec_version` and the one the release needs. A manifest's
`cli_version` is not checked: it only records which CLI last wrote the model, so it is behind any release that
changed no model (#2505).

**A model row that fails stops release prep until it passes.** Fix it, and say in the PR what was behind (manifest,
has, needs):

- **This repo's model** (`DR model` row): bring it onto the spec with the release's own build; the row's fix line
  says how (`dr upgrade --model-only`). Commit the manifest with the rest of the release. Never edit it by hand.
- **The viewer's model** (`viewer model` row): it lives in another repository, so open a PR there
  that does the same. It merges by that repo's own review, and this row passes once it has. If the row says
  `(could not read)`, run `gh auth status` and try again before reporting it as behind.

### 6. Viewer pin

`--remote` prints the bundled viewer (`VIEWER_VERSION` in `cli/scripts/download-viewer.sh`) next to
the latest viewer release. If they differ, bump the pin: edit the script and rebuild `cli/`.
Leave it only when the viewer's changelog says it needs a newer CLI than this one. Say which in the PR.

### 7. Changelogs

For each changelog being released (`cli/CHANGELOG.md` always, `spec/CHANGELOG.md` on a spec bump):

- Move the `## [Unreleased]` entries into `## [<version>] - <YYYY-MM-DD>`, and leave an empty
  `## [Unreleased]` above it.
- Open the section with a short summary paragraph of what the release is for.
- CLI only: add `**Specification Support:** v<spec version>` under the heading.
- Merge duplicate `### Added` / `### Changed` / `### Fixed` headings. Unreleased entries accumulate
  across PRs and often repeat them.
- Compare against `git log --first-parent "$PREV_CLI"..HEAD`. Add a line for any merged PR with a
  user-visible change that has no entry. Mark breaking changes and what users must do.

### 8. Test baseline

- Copy any integration skill that changed into the baseline's copy, for skills the baseline already
  has. Then run `npm run check:skill-relationships`, which requires the layer skill copies to be
  byte-identical.

  ```bash
  diff -rq integrations/claude_code/skills cli-validation/test-project/baseline/.claude/skills
  ```

- **Commit now.** `npm run test:fs-compatibility` runs
  `git checkout -- cli-validation/test-project/baseline/` when it cleans up, which silently drops
  any uncommitted baseline edit, including the `spec_version` stamp from step 4.

```bash
git add -A && git commit -m "release: CLI <cli-version>[ with spec <spec-version>]"
```

### 9. Validate

Run the `dr-release-preflight` agent with the target versions. It runs the version check (which includes the two
models' manifests, step 5a), rebuilds
and checks that generated files are unchanged, runs the spec checks and the test suites, and returns
a CLEARED or BLOCKED report. Fix what it reports, amend or add commits, and run it again until it
reports CLEARED (or CLEARED (Linux not run), below).

For reference, its suites are the CLAUDE.md ones:

- in `cli/`: `npm run test:unit`, `npm run test:integration`, `npm run test:smoke`
- at the root: `npm run test:fs-compatibility`
- in `cli/`: `npm run test:linux -- test`, the release gate's full `npm test` in a Linux container
  set up like the release workflow's test gate (`cli/scripts/test-linux.sh`). It tests the
  committed HEAD, so it runs after step 8's commit. It needs Docker and takes several minutes.
  Plain `npm run test:linux` runs only `test:integration`. That is the quick check for development,
  not the release check: one of 0.4.0's two Linux failures was a unit test.

The tag's release workflow runs the full `npm test` on Linux (ubuntu, Bun) and a fresh
`npm install -g` of the packed tarball before it publishes, so a failure there stops the publish.
It then publishes that tarball itself, after checking its checksum, rather than building again (#2641).
The macOS suites don't catch Linux-only failures: in 0.4.0 the preflight cleared on the Mac and the
tag's run failed on Linux (a Bun `fs.watch` test and a colour-output test, fixed in #1073). That is
what the Linux run is for.

A failing Linux run is a BLOCKED preflight. If Docker isn't available, the preflight reports the
Linux run as **not run**. Run `npm run test:linux -- test` on a machine with Docker before tagging.
If there is none, go on to the PR, say so in its body, and name it when you ask for the tag: only the
maintainer can accept tagging without it.

### 10. Open the PR

```bash
git push -u origin HEAD
gh pr create --title "release: CLI <cli-version>[ with spec <spec-version>]" --body "<summary, versions, preflight result, the tag commands from step 11>"
```

Report the PR link, the versions, what the release contains, the preflight result and the tag commands.
Merging publishes nothing, so the PR can merge like any other once the preflight is CLEARED, or CLEARED
(Linux not run) with that said in the PR, and CI is green.

### 11. After the PR merges: tag (maintainer confirms)

Tag the commit the release was checked on. **Pushing a `cli-v*` tag runs `.github/workflows/release.yml`, which
publishes to npm.** It needs the maintainer's explicit OK for this release; one OK covers both
tags. Push the spec tag first. The commit is the release PR's merge commit, even when main has moved
on since. If the release needs a fix after that, cut a branch from the merge commit, fix it there, run step 9
on it, tag its head, then merge the branch back to main.

Before tagging, confirm the Linux run passed: the preflight reported `npm run test:linux -- test`
as ok, or the maintainer explicitly accepted it as not run. If commits landed on the branch after the
preflight, or the merge commit differs from what it tested (main moved before the merge), run it again on
the merge commit:

```bash
(cd cli && npm run test:linux -- test)   # must end with "test:linux: PASSED"
```

A failure here means the tag's release run would fail too. Fix it on a branch cut from the merge commit, as above, before tagging.

```bash
git fetch origin main
MERGE=$(gh pr view <release-pr> --json mergeCommit --jq .mergeCommit.oid)  # or the fix branch's head
git tag spec-v<spec-version> "$MERGE"  # spec bump only
git push origin spec-v<spec-version>   # spec GitHub release (schemas tarball)
git tag cli-v<cli-version> "$MERGE"
git push origin cli-v<cli-version>     # test gate, then npm publish of the gate's tarball and GitHub release
```

Then:

- Watch the run: `gh run list --workflow release.yml -L 2`.
- Confirm the publish: `npm view @documentation-robotics/cli version`. Its
  `npm view @documentation-robotics/cli dist.shasum` is the one the gate's "Packed tarball" line logs.
- Confirm the site. Publishing the release is what changes it: the "Publish overview site" workflow runs
  when the release run finishes (`gh run list --workflow pages.yml -L 2`), and
  `node scripts/site-versions.mjs check-live` must then name the new versions (the page is cached for a
  few minutes). If it doesn't, read that run's log; `gh workflow run pages.yml` deploys again. The site
  follows the GitHub releases, so after making one by hand (the run published to npm and then failed to
  create it) run that command yourself.
- Plugin users get the new plugin version with `claude plugin marketplace update documentation-robotics`,
  then `claude plugin update dr@documentation-robotics`.

## Rules

- Never push a tag, publish, or delete or move a tag without the maintainer's explicit OK.
- Don't edit `spec/dist/` or `cli/src/schemas/bundled/` by hand; rebuild them.
- Don't tag with a failing Linux run, and don't tag without one unless the maintainer accepted
  that explicitly.
- Don't skip a failing suite. Report it. Known environment-only failures (analyzer tests that need
  a local `codebase-memory-mcp`, chat tests that need `claude`/`copilot` on PATH) must be named as
  such in the PR, with the reason.
