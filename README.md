# Documentation Robotics

Documentation Robotics (DR) keeps a typed graph of a whole software system, from the goals it serves
to the APIs, tables, screens, spans and tests that implement and check it, extracted from the code and
kept next to it. It is for developers who plan changes with a coding agent (Claude Code or GitHub
Copilot) and want each plan checked against everything it touches before the code is written, and
against the build once it is.

**Read the field guide: [tinkermonkey.github.io/documentation_robotics](https://tinkermonkey.github.io/documentation_robotics/).**
It explains the idea, follows one feature through the 13 layers, and walks the adoption path step by
step. This README gets you installed and points to the rest.

[![CLI Tests](https://github.com/tinkermonkey/documentation_robotics/actions/workflows/cli-tests.yml/badge.svg)](https://github.com/tinkermonkey/documentation_robotics/actions/workflows/cli-tests.yml)
[![CLI Version](https://img.shields.io/badge/CLI-v0.25.0-green)](cli/)
[![Specification](https://img.shields.io/badge/Specification-v0.21.0-blue)](spec/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![Documentation Robotics: code, optionally through a code graph, into an agentic coding assistant, which builds the model and the viewer, projected into 13 layers](docs/logo/hero.svg)

| Part               | What it does                                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `dr`               | The CLI: create, validate, migrate and export models                                                                          |
| `dr mcp`           | The MCP server: the whole workflow as tools for an agent                                                                      |
| `dr visualize`     | The [viewer](https://github.com/tinkermonkey/documentation_robotics_viewer): the graph, changesets on it, and comment threads |
| Claude Code plugin | Loads the MCP server in every session and adds `/dr-extract`, `/dr-plan`, `/dr-verify`, the DR agents and the layer skills    |

DR builds on [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp)'s code graph,
and on the standards its layers follow: ArchiMate, OpenAPI, JSON Schema and OpenTelemetry. Its
mappings from the code graph to the model are suggestions: the agent reads the code and decides what
goes in the model.

## Install

Requires Node.js 18 or later and [Claude Code](https://claude.com/claude-code). Extraction reads code
through [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) 0.13.0 or later (earlier versions miss
some calls through constructor-injected Python ports).

```bash
npm install -g @documentation-robotics/cli codebase-memory-mcp
dr claude install --plugin-only
```

`dr claude install --plugin-only` installs the Claude Code plugin from the copy bundled with the CLI, so
the marketplace need not be added first. To install it from GitHub instead (or to follow the plugin
without the CLI's version):

```bash
claude plugin marketplace add tinkermonkey/documentation_robotics
claude plugin install dr@documentation-robotics
```

If a `dr` plugin is already installed from either place, `dr claude install` leaves it as it is.
`dr claude remove --plugin` uninstalls the one it added.

The plugin serves whichever project a Claude Code session has open; there is nothing to configure
per project. To update later, run `npm update -g @documentation-robotics/cli`, then
`dr claude upgrade` (a plugin installed from GitHub updates with
`claude plugin marketplace update documentation-robotics` and
`claude plugin update dr@documentation-robotics`).

## Quick start

Open Claude Code in your repository and work through these in order. Each step is useful on its
own; the [field guide](https://tinkermonkey.github.io/documentation_robotics/#get-started) says what each one unlocks.

| Step                   | Ask Claude                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------- |
| 1. Set up              | `What's the DR status of this repo?`                                                   |
| 2. Extract             | `/dr-extract` (or: `Index this repo and extract a DR model from the code.`)            |
| 3. Refine              | `Open the extraction for review, then help me add the goals and features it serves.`   |
| 4. Explore             | `Which API operations have no test sketch or span?`                                    |
| Check any time         | `/dr-verify` (read-only: reports where the model and the code differ, changes nothing) |
| 5. Plan a change       | `/dr-plan let admins export orders as CSV`                                             |
| 6. Build, verify, land | `Build it from the brief, then verify the branch against the plan.`                    |

Steps 2, 3 and 5 stage their work in a changeset. You review it on the graph in the viewer
(`review_open` gives the link) and confirm the commit yourself; for a planned change, that happens
in the pull request that ships the code. How planning works:
[`docs/CHANGE_MODELING.md`](docs/CHANGE_MODELING.md).

## A short example

The CLI works without an agent too. A goal, a service that realizes it, and the spec checking the
direction of the link:

```bash
dr init --name "Shop"
dr add motivation goal "Reduce cart abandonment" --attributes '{"priority":"high"}'
dr add application applicationservice "Checkout" --attributes '{"serviceType":"synchronous"}'
dr relationship add motivation.goal.reduce-cart-abandonment \
  application.applicationservice.checkout --predicate realizes
```

```text
Error: Invalid relationship: motivation.goal.reduce-cart-abandonment --[realizes]--> application.applicationservice.checkout

Suggestions:
  • Between these types the catalog allows: application.applicationservice --[realizes]--> motivation.goal
  • Valid predicates for motivation.goal: aggregates, influence, specializes
  • No valid destinations for motivation.goal --[realizes]-->
```

The service realizes the goal, not the other way round:

```bash
dr relationship add application.applicationservice.checkout \
  motivation.goal.reduce-cart-abandonment --predicate realizes
```

```text
✓ Added relationship: application.applicationservice.checkout realizes motivation.goal.reduce-cart-abandonment (many-to-many, medium strength)
```

More by hand:

- `dr changeset create`, `dr changeset preview` and `dr changeset commit` plan a change without an
  agent.
- `dr visualize` serves the viewer, with DrBot (it stages changes in a changeset for you to
  review; `--read-only` turns that off).
- `dr upgrade --dry-run` migrates a model to the current spec version.
- `dr conformance`, `dr audit`, `dr trace`, `dr stats` check and explore a model.
- `dr export <format>`: ArchiMate, OpenAPI, JSON Schema, PlantUML, GraphML, Markdown, Mermaid.
- `dr analyzer` indexes a codebase with codebase-memory-mcp.
- `dr farm` manages a set of models across repositories.
- `dr claude install` / `dr copilot install` copy the agents, commands and skills into a project, for
  GitHub Copilot or a project-scoped Claude Code setup. With Claude Code, the plugin above is simpler.
  `dr copilot install` doesn't edit your MCP config: to give Copilot the dr tools and the extract and plan
  prompts, add the `dr mcp` server to its MCP config yourself.

The full command reference is in [`cli/README.md`](cli/README.md).

## The 13 layers

| #   | Layer                                                | Focus         | Standard      |
| --- | ---------------------------------------------------- | ------------- | ------------- |
| 01  | [Motivation](spec/layers/01-motivation.layer.json)   | WHY           | ArchiMate 3.2 |
| 02  | [Business](spec/layers/02-business.layer.json)       | WHAT          | ArchiMate 3.2 |
| 03  | [Product](spec/layers/03-product.layer.json)         | WHAT DELIVERS | _Custom_      |
| 04  | [Security](spec/layers/04-security.layer.json)       | WHO CAN       | _Custom_      |
| 05  | [Application](spec/layers/05-application.layer.json) | HOW           | ArchiMate 3.2 |
| 06  | [Technology](spec/layers/06-technology.layer.json)   | WITH WHAT     | ArchiMate 3.2 |
| 07  | [API](spec/layers/07-api.layer.json)                 | INTERFACE     | OpenAPI 3.0   |
| 08  | [Data Model](spec/layers/08-data-model.layer.json)   | STRUCTURE     | JSON Schema   |
| 09  | [Data Store](spec/layers/09-data-store.layer.json)   | STORAGE       | SQL DDL       |
| 10  | [UX](spec/layers/10-ux.layer.json)                   | PRESENTATION  | _Custom_      |
| 11  | [Navigation](spec/layers/11-navigation.layer.json)   | FLOW          | _Custom_      |
| 12  | [APM/Observability](spec/layers/12-apm.layer.json)   | OBSERVE       | OpenTelemetry |
| 13  | [Testing](spec/layers/13-testing.layer.json)         | VERIFY        | _Custom_      |

Relationship direction follows the predicate, not the layer order; the
[design charter](spec/DESIGN_CHARTER.md) says what the spec, its nodes and its relationships are for,
and how a change to them is judged.

## Documentation

| Read                                                                    | For                                                                           |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [Field guide](https://tinkermonkey.github.io/documentation_robotics/)   | The idea, a worked example, the adoption path, and where things stand         |
| [`docs/CHANGE_MODELING.md`](docs/CHANGE_MODELING.md)                    | How a change is planned, pressure-tested, verified and landed; every MCP tool |
| [`docs/EXTRACTION_STRATEGY.md`](docs/EXTRACTION_STRATEGY.md)            | How extraction reads code, and its measurements                               |
| [`docs/VISION.md`](docs/VISION.md)                                      | The reasoning and open questions, for contributors                            |
| [`spec/`](spec/) and [`spec/DESIGN_CHARTER.md`](spec/DESIGN_CHARTER.md) | The specification, and how a change to it is judged                           |
| [`cli/README.md`](cli/README.md)                                        | Every CLI command                                                             |
| [`integrations/claude_code/`](integrations/claude_code/)                | The plugin's agents, commands and skills                                      |
| [`docs/CODEBASE.md`](docs/CODEBASE.md)                                  | How the repository is laid out, for contributors                              |
| Changelogs: [CLI](cli/CHANGELOG.md), [spec](spec/CHANGELOG.md)          | What changed in each release                                                  |

## Contributing

- [CONTRIBUTING.md](CONTRIBUTING.md): general guidelines
- [spec/CONTRIBUTING.md](spec/CONTRIBUTING.md): specification changes
- [spec/GOVERNANCE.md](spec/GOVERNANCE.md): spec governance
- [RELEASE_PROCESS.md](RELEASE_PROCESS.md): releases (Semantic Versioning 2.0.0)
- The field guide is `site/index.html`; merging a change to it publishes the site. It writes no version
  numbers: the deploy fills in the published ones.

Questions go to [GitHub Discussions](https://github.com/tinkermonkey/documentation_robotics/discussions),
bugs to [GitHub Issues](https://github.com/tinkermonkey/documentation_robotics/issues).

## License

MIT, see [LICENSE](LICENSE). Documentation Robotics builds on ArchiMate® (a registered trademark of
The Open Group), the OpenAPI Specification (OpenAPI Initiative), JSON Schema, OpenTelemetry (Cloud
Native Computing Foundation) and W3C Trace Context.
