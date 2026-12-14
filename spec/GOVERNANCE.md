# Specification Governance

How changes to the Documentation Robotics specification are decided and released today. The specification has one maintainer, [tinkermonkey](https://github.com/tinkermonkey), so this page describes a small, practical process rather than a committee's.

## Who decides

The maintainer decides what goes into the specification. [DESIGN_CHARTER.md](DESIGN_CHARTER.md) states what a node and a relationship are meant to model, and is the test a proposed change is judged against.

## How a change is proposed

- **A gap or an error in the specification** (a missing element type, relationship or attribute, a wrong description): open an issue, or say so in a pull request. Spec changes are worked out as proposals against the DR taxonomy in [Context Studio](https://github.com/tinkermonkey/context-studio), where the maintainer reviews each one. The changelog names the proposal each change came from (for example "Context Studio b624df13").
- **Editorial fixes** (typos, wording, broken links, examples): a pull request is enough.

Nothing is changed in `spec/schemas/` or `spec/layers/` until the maintainer has accepted the change. The steps for editing the sources and rebuilding `spec/dist/` are in the repository's [CLAUDE.md](../CLAUDE.md).

## Versions

The specification is versioned in [VERSION](VERSION), separately from the CLI, and each release is recorded in [CHANGELOG.md](CHANGELOG.md).

The specification is before 1.0, so a minor version can carry a breaking change: a renamed type or value, or a retired relationship type. When it does:

- the changelog says what breaks and what a model has to change;
- `dr upgrade` migrates a model in place, and anything it can't carry over (a relationship whose type was retired with no replacement) is written to a changeset you can review and restore from, never dropped silently.

Additive changes (a new type, relationship or optional attribute) keep every existing model valid, and `dr upgrade` only stamps the new version.

Releases are prepared with the `/dr-release-prep` command, which updates the versions, the changelogs and the bundled spec together.

## Questions

[GitHub Issues](https://github.com/tinkermonkey/documentation_robotics/issues) for proposals and problems, [GitHub Discussions](https://github.com/tinkermonkey/documentation_robotics/discussions) for general questions.
