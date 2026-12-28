# Contributing to Documentation Robotics

Thank you for your interest in contributing!

## Prerequisites

Before contributing, ensure you have:

- **Node.js 18 or higher**
- **npm** (Node package manager)
- **Git**
- **Python**, for [pre-commit](https://pre-commit.com)

## Important: Pre-commit Hooks Required

**Before contributing, set up pre-commit hooks:**

```bash
# Install pre-commit
pip install pre-commit

# Install the git hooks
pre-commit install

# Verify installation
pre-commit run --all-files
```

The hooks are defined in [.pre-commit-config.yaml](.pre-commit-config.yaml).

**Why?** Pre-commit hooks catch issues locally before commit, preventing CI failures and speeding up the review process.

## Types of Contributions

### Contributing to the Specification

For specification contributions (new layers, entities, changes):

- See [spec/CONTRIBUTING.md](spec/CONTRIBUTING.md)
- Follow the governance process in [spec/GOVERNANCE.md](spec/GOVERNANCE.md)

### Contributing to the CLI Tool

For CLI improvements (features, bug fixes):

- See [cli/CONTRIBUTING.md](cli/CONTRIBUTING.md)
- Run tests: `cd cli && npm run test`

## Quick Start

### 1. Fork and Clone

```bash
git clone https://github.com/tinkermonkey/documentation_robotics.git
cd documentation_robotics
```

### 2. Set Up Development Environment

```bash
# Install pre-commit (REQUIRED)
pip install pre-commit
pre-commit install

# For CLI development
cd cli
npm install
npm run build
cd ..

# A new git worktree starts with no node_modules and no cli/src/generated/:
# run `npm ci` at the root and in cli/, then `npm run build` in cli/.

# For spec work: markdownlint-cli and ajv-cli come with the root install
npm ci
```

### 3. Create a Branch

```bash
git checkout -b feature/your-feature-name
# or
git checkout -b fix/your-bug-fix
```

### 4. Make Changes

Edit files, following the appropriate style guides.

### 5. Validate Locally

```bash
# Pre-commit hooks run automatically on commit
git add .
git commit -m "your message"

# Or run manually
pre-commit run --all-files

# For CLI changes, also run tests
cd cli
npm run test
```

### 6. Push and Create PR

```bash
git push origin feature/your-feature-name
# Then create PR on GitHub
```

## Development Workflow

### Specification Changes

```bash
# 1. Edit the hand-maintained sources
vim spec/layers/01-motivation.layer.json
vim spec/schemas/nodes/motivation/goal.node.schema.json

# 2. Compile spec/dist/ (at the repo root), then sync it into the CLI
npm run build:spec
cd cli && npm run build && cd ..

# 3. Validate
pre-commit run --all-files

# 4. Update CHANGELOG
vim spec/CHANGELOG.md

# 5. Commit the sources and spec/dist/ together
git add spec/
git commit -m "spec: add new entity to motivation layer"
```

Never edit `spec/dist/` or `cli/src/schemas/bundled/` by hand: both are generated.

### CLI Changes

```bash
# 1. Make changes
vim cli/src/commands/new-command.ts

# 2. Add tests
vim cli/tests/unit/new-command.test.ts

# 3. Run tests
cd cli
npm run test

# 4. Commit (pre-commit formats with Prettier)
git add .
git commit -m "feat(cli): add new command"
```

### Building the CLI Package

For building and packaging the CLI:

```bash
# Build package
cd cli
npm run build

# Test locally
npm install -g .
dr --help
```

For development builds:

```bash
cd cli
npm install
npm run build
npm link
```

## Code Style

### TypeScript (CLI)

- **Formatter:** Prettier
- **Linting and type checking:** `npm run lint` and `npm run type-check` in `cli/` (both run `tsc --noEmit`)

Pre-commit hooks enforce these automatically.

### Markdown (Documentation)

- Follow [markdownlint](https://github.com/DavidAnson/markdownlint) rules
- See `.markdownlint.json` for configuration
- Auto-fix: `markdownlint --fix '**/*.md'`

### YAML (Model Files)

- 2-space indentation
- No tabs
- Valid YAML syntax

### JSON (Schemas)

- Valid JSON syntax
- JSON Schemas must conform to Draft 7
- Use `ajv` for validation

## Testing

### Specification

- All schemas must be valid JSON Schema Draft 7
- Example models must validate against schemas
- All markdown links must be valid

### CLI

```bash
cd cli

# Run all tests
npm run test

# Run with coverage
npm run test:coverage

# Run specific tests
npm run test:unit
npm run test:integration

# Type checking
npm run type-check

# Linting
npm run lint
```

CI runs the unit tests and a smoke suite on every pull request against `main`. Run the integration
tests locally.
The test blocks are listed in `cli/scripts/test-blocks.mjs`: a new folder under `cli/tests` goes in
one of them (the benchmarks and test fixtures apart).

## Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
type(scope): short description

Longer description if needed

Fixes #123
```

**Types:**

- `feat`: New feature
- `fix`: Bug fix
- `docs`: Documentation only
- `spec`: Specification changes
- `test`: Add/update tests
- `chore`: Maintenance tasks
- `refactor`: Code refactoring

**Scopes:**

- `spec`: Specification changes
- `cli`: CLI tool changes
- `core`: Core specification documents
- `layer`: Layer-specific changes (e.g., `layer/motivation`)
- `conformance`: Conformance-related changes

**Examples:**

```
spec: add new entity type to motivation layer
fix(cli): correct validation error message
docs: update getting started guide
feat(cli): add export to JSON format
```

## Pull Request Process

### 1. Create Quality PR

- [ ] Descriptive title following commit message format
- [ ] Clear description of changes
- [ ] Link to related issues
- [ ] All pre-commit hooks pass
- [ ] All tests pass (for CLI changes)
- [ ] Documentation updated
- [ ] CHANGELOG updated (for significant changes)

### 2. PR Description

Include what applies:

- **Specification changes:** an impact assessment
- **CLI changes:** testing evidence
- **Breaking changes:** a migration guide
- **Model-relevant source changes** (`cli/src`, `spec/schemas`, `spec/layers`, `integrations`, `scripts` and the other paths in `scripts/dr-model-check.mjs`): a change to `documentation-robotics/`, or a `## DR model check` section recording a zero-card extract, as [CLAUDE.md](CLAUDE.md) describes. CI checks it; running `scripts/dr-model-check.mjs` yourself needs Node 22.18 or later.

### 3. Review Process

- Maintainers will review your PR
- Address feedback promptly
- Keep PR focused and small
- One feature/fix per PR

### 4. Merge Requirements

- [ ] At least one maintainer approval
- [ ] All conversations resolved
- [ ] Pre-commit hooks pass
- [ ] Tests pass (for CLI)
- [ ] Documentation complete

## Issue Reporting

### Before Creating an Issue

1. Search existing issues
2. Check if it's already documented
3. Verify you're using the latest version

### Creating an Issue

Say whether it concerns the specification or the CLI, and include:

- Clear description
- Steps to reproduce (for bugs)
- Expected vs. actual behavior
- Environment details
- Example code/models

## Getting Help

- **Questions:** [GitHub Discussions](https://github.com/tinkermonkey/documentation_robotics/discussions)
- **Issues:** [GitHub Issues](https://github.com/tinkermonkey/documentation_robotics/issues)
- **Pre-commit help:** See the [pre-commit documentation](https://pre-commit.com)
- **Specification questions:** See [spec/CONTRIBUTING.md](spec/CONTRIBUTING.md)

## Code of Conduct

Be respectful and constructive.

## License

By contributing, you agree that your contributions will be licensed under the MIT License.

---

**Ready to contribute?**

1. Install pre-commit: `pip install pre-commit && pre-commit install`
2. Pick an issue or propose a new feature
3. Start coding

Thank you for contributing.
