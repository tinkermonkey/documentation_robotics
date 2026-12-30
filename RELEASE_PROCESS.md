# Release Process for Documentation Robotics

This document describes how the specification and the CLI are released. The step-by-step procedure,
which an agent can run up to the release pull request, is the `/dr-release-prep` command in
[`.claude/commands/dr-release-prep.md`](.claude/commands/dr-release-prep.md). This page is the
overview.

## Release Types

There are two release types, versioned independently with [Semantic Versioning 2.0.0](https://semver.org):

| Release Type  | Tag Format        | Version lives in   | What the tag publishes                                             |
| ------------- | ----------------- | ------------------ | ------------------------------------------------------------------ |
| Specification | `spec-v{version}` | `spec/VERSION`     | A GitHub release with `schemas-{version}.tar.gz` and `.zip`        |
| CLI           | `cli-v{version}`  | `cli/package.json` | The npm package `@documentation-robotics/cli` and a GitHub release |

The CLI can be ahead of the spec. A CLI release always bundles the spec at its current version; a spec
release is made only when spec sources (`spec/schemas`, `spec/layers`) changed since the last
`spec-v*` tag.

## Never Edit Generated Files

These are generated from the hand-maintained spec sources and are overwritten on every build:

- `spec/dist/**`: compiled by `npm run build:spec` at the repository root
- `cli/src/schemas/bundled/**`: synced from `spec/dist/` by `npm run build` in `cli/`

After editing spec sources, run both, and commit the sources and `spec/dist/` together:

```bash
npm run build:spec       # spec/schemas + spec/layers -> spec/dist/
cd cli && npm run build  # spec/dist/ -> cli/src/schemas/bundled/
```

## Where Versions Live

`npx tsx scripts/release-versions.ts` checks every place a version is written and reports what is
stale; `--set` writes the hand-edited ones (`cli/package.json` and its lockfile, the Claude Code
plugin's `plugin.json`, the README badges, the versions in `CLAUDE.md`, `spec/VERSION`, and the test
baseline's `spec_version`). The changelogs and, on a spec bump, the migration entry in
`cli/src/core/migration-registry.ts` are edited by hand.

The overview site (`site/index.html`) is not one of them. It holds placeholders that its deploy fills
from the published GitHub releases (`scripts/site-versions.mjs`), so merging a release pull request
changes no version it shows, and publishing the release does.

## Steps

1. **Branch.** From an up-to-date, clean `main`, create `release/cli-<version>[-spec-<version>]`.
2. **Decide the versions** from what changed since the last `cli-v*` and `spec-v*` tags, or use
   the ones the release was asked for. While the CLI is 0.x, any change to a command, MCP tool, file format or
   default behaviour is at least a minor bump; a fix-only release is a patch.
3. **Check the tags are free**: `npx tsx scripts/release-versions.ts --cli <v> [--spec <v>] --remote`.
4. **Write the versions**: the same command with `--set`.
5. **Spec bump only:** add the migration entry, regenerate the generated tables the command lists,
   and rebuild (`npm run build:spec`, then `npm run build` in `cli/`).
6. **Changelogs:** move the `[Unreleased]` entries of `cli/CHANGELOG.md` (and `spec/CHANGELOG.md` on a
   spec bump) under the new version and date.
7. **Validate:** the unit, integration and smoke suites in `cli/`, `npm run test:fs-compatibility` at
   the root, and the full suite on Linux (`npm run test:linux -- test` in `cli/`, which needs Docker).
8. **Open the release pull request** and merge it once the preflight is CLEARED, or CLEARED (Linux not run) with
   that said in the pull request, and CI is green. A merge publishes nothing.
9. **Tag the merge commit**, or the head of a fix branch cut from it, once the maintainer confirms. Push the spec tag first:

   ```bash
   git tag spec-v<spec-version> <merge-commit>   # spec bump only
   git push origin spec-v<spec-version>
   git tag cli-v<cli-version> <merge-commit>
   git push origin cli-v<cli-version>            # runs the test gate, then publishes to npm
   ```

Pushing a `cli-v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml). Its
test gate builds the CLI on Linux, packs the npm tarball, installs that tarball fresh and runs the full
test suite; a failure there, or a tag that doesn't name the version in `cli/package.json`, stops the
publish.

The publishing job builds nothing (#2641). It downloads the tarball the gate uploaded, stops if its
sha256 differs from the one the gate recorded, publishes that file with
[provenance](https://docs.npmjs.com/generating-provenance-statements)
(`npm publish <tarball> --provenance`; npm takes a
[tarball as the package to publish](https://docs.npmjs.com/cli/v11/commands/npm-publish)), and
attaches the files of its `dist/` to the GitHub release. The `shasum` that
`npm view @documentation-robotics/cli dist.shasum` reports is therefore that of the tested file, which
the gate's log prints.

## After a Release

```bash
npm view @documentation-robotics/cli version   # confirm the publish
npm view @documentation-robotics/cli dist.shasum   # the one the release gate's "Packed tarball" line logs
npm install -g @documentation-robotics/cli
dr --version
```

Plugin users update with `claude plugin marketplace update documentation-robotics`, then
`claude plugin update dr@documentation-robotics`; users who installed the plugin through the CLI run
`dr claude upgrade`.

## Related Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md) - Contribution guidelines
- [cli/CHANGELOG.md](cli/CHANGELOG.md) - CLI release history
- [spec/CHANGELOG.md](spec/CHANGELOG.md) - Spec release history
- [cli/README.md](cli/README.md) - CLI installation and usage
