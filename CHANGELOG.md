# Changelog

Changes to the repository as a whole. Each component keeps its own changelog:

- Specification: [spec/CHANGELOG.md](spec/CHANGELOG.md)
- CLI: [cli/CHANGELOG.md](cli/CHANGELOG.md)

## 2025-12-28

- Renamed `cli-bun/` to `cli/`, now the only CLI. The npm package name, `@documentation-robotics/cli`, is unchanged.

## 2025-12-26

- Removed the Python CLI. Install the TypeScript CLI with `npm install -g @documentation-robotics/cli`; models made by either CLI are compatible. The Python CLI's last release, 0.8.0, carries its own changelog.
