# Documentation Robotics Specification

> **Part of [Documentation Robotics](../README.md)** - For project overview and tooling, see the [main README](../README.md).

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](../LICENSE)

The current version is in [VERSION](VERSION), and what changed in each release in [CHANGELOG.md](CHANGELOG.md).

## Overview

This directory contains the complete Documentation Robotics Specification, a standards-based approach to modeling enterprise and software architecture as a federated architecture data model across 13 interconnected layers.

## Quick Links

- **[Browse Layer Specifications](layers/)** - 13 interconnected layers
- **[Use the CLI](../cli/)** - Reference implementation
- **[Contribute](CONTRIBUTING.md)** - How to contribute
- **[Governance](GOVERNANCE.md)** - Change process

## Directory Structure

```
spec/
├── VERSION                     # Current specification version
├── CHANGELOG.md                # Version history and changes
├── DESIGN_CHARTER.md           # What the spec is for, and how a change to it is judged
├── GOVERNANCE.md               # Governance model
├── CONTRIBUTING.md             # Contribution guidelines
├── README.md                   # This file
│
├── layers/                     # Layer instance files (normative source of truth)
│   ├── 01-motivation.layer.json    # Layer metadata, entity types, relationship declarations
│   ├── 02-business.layer.json
│   ├── ...                         # One .layer.json per layer (13 total)
│   └── 13-testing.layer.json
│
├── schemas/                    # JSON Schemas (normative)
│   ├── base/                        # Spec-level base schemas
│   │   ├── spec-layer.schema.json           # Validates .layer.json files
│   │   ├── spec-node.schema.json            # Base schema for model node instances
│   │   ├── spec-node-relationship.schema.json  # Spec relationship schemas
│   │   ├── model-node-relationship.schema.json # Model-level relationship validation
│   │   ├── predicate-catalog.schema.json    # Predicate catalog schema
│   │   ├── predicates.json                  # Semantic predicate definitions
│   │   ├── attribute-spec.schema.json       # AttributeSpec for relationship attributes
│   │   ├── spec-mapping.schema.json         # Format of a spec mapping (spec/mappings/)
│   │   ├── analyzer-*.schema.json           # Format of an analyzer spec (spec/analyzers/)
│   │   └── source-references.schema.json    # Source code location tracking
│   ├── nodes/                       # Per-type node schemas (.node.schema.json)
│   │   ├── motivation/                  # Per-layer subdirectories
│   │   ├── business/
│   │   ├── ...                          # 13 layers total
│   │   └── testing/
│   └── relationships/               # Per-type relationship schemas (.relationship.schema.json)
│       ├── motivation/                  # Per-layer subdirectories
│       ├── business/
│       ├── ...                          # 13 layers total
│       └── testing/
│
├── mappings/                   # Mappings that read the spec as another vocabulary; see mappings/README.md
│   ├── c4/                          # C4 context, container and component diagrams
│   ├── c4-deployment/               # C4 deployment diagrams
│   └── c4-dynamic/                  # C4 dynamic diagrams
│
├── analyzers/                  # How a code analyzer's graph maps onto the spec (cbm: codebase-memory-mcp)
├── scripts/                    # build-spec.ts: compiles the sources into dist/ (npm run build:spec)
├── tools/                      # Spec tooling; see tools/README.md
├── neo4j/                      # Explore the spec in Neo4j; see neo4j/README.md
│
├── browser/                    # Generated layer reports (human-readable markdown)
│   ├── 01-motivation-layer-report.md
│   ├── ...                         # One report per layer
│   └── README.md
│
└── dist/                       # Compiled spec (auto-generated, committed)
    ├── manifest.json               # Index of all layers
    ├── base.json                   # All base schemas + predicates consolidated
    ├── {layer}.json                # One per layer: nodeSchemas + relationshipSchemas
    ├── analyzers/                  # Compiled analyzer specs: manifest.json + {id}.json
    └── mappings/                   # Compiled spec mappings: manifest.json + {id}.json
```

## Schema-Driven Documentation Model

The specification uses a **schema-driven documentation model**: JSON spec instances are the source of truth, and markdown is generated from them for human readability.

### Schema Architecture

- **Base schema** (`schemas/base/spec-node.schema.json`) - Validates model node instances with common fields (id, spec_node_id, type, name, attributes, metadata)
- **Per-type schemas** (`nodes/**/*.node.schema.json`) - Extend the base schema via `allOf` to add type-specific attribute constraints
- **Spec-level schemas** (`schemas/base/`) - Validate specification artifacts (`.layer.json` files, relationships)
- **Model-level relationship schema** (`schemas/base/model-node-relationship.schema.json`) - Validates a relationship in a user's model against its relationship type

### Source of Truth

- **`.layer.json` files** (`spec/layers/`) - Define each layer's metadata, purpose, entity types, and relationships
- **`.node.schema.json` files** (`spec/schemas/nodes/`) - Per-type JSON Schemas defining type-specific attribute constraints for model node instances
- **`.relationship.schema.json` files** (`spec/schemas/relationships/`) - Per-type relationship schemas with source/destination constraints
- **Generated reports** (`spec/browser/`) - Human-readable markdown generated from JSON specs

#### Relationship schema file names

A relationship schema lives in its source layer's directory and is named
`{sourceType}.{predicate}.{destinationType}.relationship.schema.json`. When the destination's type
name is defined in more than one layer (today `view`, `validationrule` and `retentionpolicy`), the
destination's layer goes in front of its type:
`{sourceType}.{predicate}.{destinationLayer}.{destinationType}.relationship.schema.json`, for example
`testing/testcasesketch.tests.security.validationrule.relationship.schema.json`. The source type is
never qualified, because the directory already names its layer.

Every triple has exactly one such name: the layer is required for an ambiguous destination and not
allowed otherwise. No segment contains a dot, so the stem splits on `.` into three segments
(unqualified) or four (the third is the destination layer). The JSON content (`properties.id` and
the source and destination ids) stays the authority on the triple, and `npm run build:spec` refuses
a file whose name doesn't match it. If a new node type reuses a type name from another layer, the
build lists the existing files to rename (`git mv`, content unchanged). The rule is implemented in
`spec/scripts/lib/relationship-file-name.ts`.

### Workflow

1. Edit the JSON source files (`.layer.json`, `.node.schema.json`, or `.relationship.schema.json`)
2. Run `npm run build:spec` at the repository root to compile `spec/dist/`, then `npm run build` in
   `cli/` to sync it into the CLI
3. Run `npm run generate:layer-reports` at the repository root to regenerate the reports in
   `spec/browser/`
4. Commit the JSON source files, `spec/dist/` and the generated reports together

## The Vision

The specification aims to be a comprehensive, standards-based approach to describing:

- **What** a software system is
- **How** it works
- **Why** it works that way
- **How to observe it** in production

**Key Principles:**

- **Standards-first** - Use excellent existing standards to their fullest extent
- **Minimal invention** - Only add glue between standards and fill critical gaps
- **Federated approach** - Each layer uses optimal standards, integrated via ArchiMate spine
- **As simple as possible** - While being reasonably complete
- **Tool ecosystem access** - Compatible with hundreds of existing tools

For the broader motivation, see the [overview](https://tinkermonkey.github.io/documentation_robotics/) and [VISION.md](../docs/VISION.md).

## How to Read This Specification

1. Start with the [overview](https://tinkermonkey.github.io/documentation_robotics/) - Get the big picture and understand the 13-layer architecture
2. Browse [layer specifications](layers/) relevant to your work
3. Use the [CLI tool](../cli/) to validate and work with models

> **Note:** Layer reports in `spec/browser/` are generated from JSON spec instances (`.layer.json` and `.node.schema.json`). To modify layer specifications, edit the JSON source files and follow the workflow above.

## Specification Highlights

### Standards-First Approach

This specification **leverages existing standards** for most of its layers:

| Standard            | Layers             | Status      |
| ------------------- | ------------------ | ----------- |
| ArchiMate 3.2       | 01, 02, 05, 06     | Established |
| OpenAPI 3.0         | 07                 | Established |
| JSON Schema Draft 7 | 08                 | Established |
| OpenTelemetry 1.0+  | 12                 | Established |
| SQL DDL             | 09                 | Established |
| **Custom**          | 03, 04, 10, 11, 13 | New         |

Five of the thirteen layers are custom; the other eight follow an existing standard.

The standard behind each layer is listed in [The 13 layers](../README.md#the-13-layers) in the main README.

### 13 Interconnected Layers

The specification defines 13 layers that cover the complete software system lifecycle:

```
01. Motivation       WHY        Goals, requirements, stakeholders
02. Business         WHAT       Business processes and services
03. Product          WHAT DELIVERS Personas, capabilities, features, workflows, milestones
04. Security         WHO CAN    Access control and policies
05. Application      HOW        Application services and components
06. Technology       WITH WHAT  Technology stack and platforms
07. API              INTERFACE  Service contracts (OpenAPI)
08. Data Model       STRUCTURE  Data definitions (JSON Schema)
09. Data Store       STORAGE    Database schemas (SQL DDL)
10. UX               PRESENT    User experience (three-tier: libraries, applications, specs)
11. Navigation       FLOW       Navigation and routing
12. APM              OBSERVE    Monitoring and tracing (OTel)
13. Testing          VERIFY     Test coverage modeling
```

For detailed layer descriptions and relationships, see [The 13 Layers](../README.md#the-13-layers) in the main README.

Each layer specification includes:

- **Purpose** - What the layer models
- **Entity Types** - Elements that can be defined
- **Relationships** - How elements relate within and across layers
- **Standards** - Which standard is used (if applicable)
- **Validation Rules** - What makes a valid layer model

### Federation Pattern

ArchiMate serves as the architectural **spine**, integrating specialized standards:

```
    ArchiMate Model (Structural Spine)
            │
    ┌───────┼───────┬───────┬───────┐
    ▼       ▼       ▼       ▼       ▼
OpenAPI  JSON     UX     Security  OTel
 Specs  Schema   Specs   Model   Config
```

Each layer validates independently, then cross-layer references are validated.

### Pragmatic Layer Ordering

Layers are ordered to match **real-world design workflow**:

1. **Strategy First** (Layers 01-03) - Why, what, what delivers
2. **Architecture** (Layers 04-06) - Who can, how, with what (technology as constraint)
3. **Detailed Design** (Layers 07-11) - Specifications within tech constraints
4. **Operations and verification** (Layers 12-13) - Runtime observability and test coverage

Layer order is presentation order: a relationship's direction comes from its predicate, not from the layers it joins (see [DESIGN_CHARTER.md](DESIGN_CHARTER.md)).

See [CHANGELOG.md](CHANGELOG.md) for layer design rationale.

## Key Features

- **Standards-Based** - Uses ArchiMate, OpenAPI, JSON Schema, OpenTelemetry
- **Tool-Friendly** - Compatible with hundreds of existing tools
- **Federated** - Each layer uses optimal standard, integrated via ArchiMate
- **Validated** - JSON Schemas and conformance test suite included
- **Extensible** - Clear extension points for domain-specific needs
- **Traceable** - Cross-layer references enable requirements traceability
- **Pragmatic** - Layer ordering matches real-world workflows

## Release History

What each release added, from the source reference infrastructure and the Testing layer to the
current version, is in [CHANGELOG.md](CHANGELOG.md).

## Getting Started

### Read the Specification

```bash
# Clone the repository
git clone https://github.com/tinkermonkey/documentation_robotics.git
cd documentation_robotics/spec

# Browse layer instance files
ls layers/*.layer.json

# Browse generated layer reports
ls browser/*-layer-report.md
```

### Use the CLI Tool

```bash
# Install the CLI tool
npm install -g @documentation-robotics/cli

# Create and validate a model, in your project's directory
dr init my-project
dr add motivation goal "Improve customer satisfaction" --attributes '{"priority":"high"}'
dr validate
```

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for:

- How to report issues
- How to propose changes
- Style guidelines
- Review process

## Governance

This specification follows a defined governance model. See [GOVERNANCE.md](GOVERNANCE.md) for:

- Change process
- Decision-making
- Versioning policy
- Deprecation policy

## Support

- **Questions:** [GitHub Discussions](https://github.com/tinkermonkey/documentation_robotics/discussions)
- **Issues:** [GitHub Issues](https://github.com/tinkermonkey/documentation_robotics/issues)
- **Implementation Help:** See [CLI documentation](../cli/)

## License

This specification is licensed under the MIT License. See [../LICENSE](../LICENSE) for details.

## Acknowledgments

This specification builds upon and integrates:

- **ArchiMate®** - Registered trademark of The Open Group
- **OpenAPI Specification** - OpenAPI Initiative
- **JSON Schema** - JSON Schema team
- **OpenTelemetry** - Cloud Native Computing Foundation
- **W3C Trace Context** - World Wide Web Consortium

## Citation

If you use this specification in academic work, please cite:

```bibtex
@techreport{documentation-robotics-spec,
  title = {Documentation Robotics Specification},
  note = {Cite the version in spec/VERSION},
  year = {2026},
  url = {https://github.com/tinkermonkey/documentation_robotics/tree/main/spec}
}
```

---

**Ready to get started?** See the [CLI documentation](../cli/) to begin working with models.
