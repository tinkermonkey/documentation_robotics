# GitHub Workflows

| File                    | Name                   | Triggers                                        |
| ----------------------- | ---------------------- | ----------------------------------------------- |
| `cli-tests.yml`         | CLI Tests              | pull_request, push to `main`, workflow_dispatch |
| `release.yml`           | Release                | push                                            |
| `ts-cli-regression.yml` | CLI Regression Suite   | workflow_dispatch                               |
| `validate-docs.yml`     | Validate Documentation | workflow_dispatch                               |

## CLI Tests (`cli-tests.yml`)

Runs on every pull request against `main`, on pushes to `main` and on manual dispatch. A newer push
to a pull request cancels the run in progress.

- **Unit Tests (`<block>`)**: the whole unit suite, one job per block, side by side. The blocks
  are defined in `cli/scripts/test-blocks.mjs`, which **List Unit Test Blocks** reads; it fails on a
  test file under `cli/tests` that no block runs (`performance/` and `fixtures/` apart), or that two
  do. A block with `shards` there gets that many jobs, each running a part of its files: `mcp`, the
  slowest, runs as `Unit Tests (mcp 1/4)` to `(mcp 4/4)`. Each job installs `codebase-memory-mcp` at
  `release.yml`'s version.
- **Unit Tests**: green only when every one of those jobs passed. The one check to require or look
  for.
- **Save Unit Test Times**: after a run whose jobs all passed, caches how long each sharded test file
  took. The next run's listing picks one such set, and every shard reads that one, so the shards add
  up to the whole block and stay even. Without a set (the first run, or an evicted cache) the files
  are cut by count: still all run, less evenly.
- **Build & Smoke Tests**: installs the CLI, builds it, runs lint and the curated smoke suite
  (`cli/tests/ci-smoke.manifest.ts`, what `npm run test:smoke` runs locally).
- **Validate Specification and Schemas**: JSON Schema syntax for every node and relationship
  schema, markdown lint, the check that `cli/src/schemas/bundled/` matches `spec/dist/`, and the
  checks that the generated plugin agents, the shared skill copies and the layer skills (their
  relationship tables and copies) match their sources.
- **Comprehensive Tests**: visualization and performance suites; runs on manual dispatch only.

Beyond the smoke suite's files, the integration tests are not run here, nor are the compatibility
tests: run them locally (`npm test` in `cli/`,
which the release gate also runs). See `CLAUDE.md`, "Testing".

## Other workflows

The remaining workflows run on manual dispatch (or on push for the release workflow); trigger
them from the Actions tab or with:

```bash
gh workflow run <file> --ref <branch>
```

## History

Specification validation used to live in `spec-validation.yml`; it was consolidated into the
`spec-validation` job of `cli-tests.yml` and the old file removed on 2026-10-28. Pull-request
triggers were disabled for a period while pre-commit hooks were set up; `cli-tests.yml` has run
on pull requests since PR #974.
