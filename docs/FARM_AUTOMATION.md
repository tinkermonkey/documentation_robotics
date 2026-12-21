# Farm Automation Guide

## Overview

Automation support for the `dr farm` command group enables unattended operation from cron jobs and CI pipelines. Key features include:

- **Structured JSON output** (`--format json`) for all farm subcommands
- **A sync that reads, not writes**: `dr farm sync` pulls each project and reports what changed; the model changes come from `codebase_extract` in each project
- **Concurrent processing** (`--concurrency <n>`) for multi-project performance
- **Lightweight status checks** using commit comparison instead of full diffs
- **Standardized exit codes** (0 = success, 1 = issues found, 2 = error)

## Which farm, and its format

Every `dr farm` command uses the farm in use: the folder `DR_FARM_PATH` names, else a `farm.yaml`
found upward from the working directory, else the **user farm** at
`$XDG_CONFIG_HOME/dr/farm.yaml` (`~/.config/dr/farm.yaml`), created empty the first time
`dr farm add` writes to it.

`farm.yaml` is `dr-farm-v2`: one project per git repository.

```yaml
schema: dr-farm-v2
name: my-farm
projects:
  auth-service:
    name: auth-service
    repository: ../auth-service # the main checkout: farm-relative or absolute
    model: ../auth-service/documentation-robotics/model
    remote: https://github.com/org/auth-service.git
```

Checkouts are not recorded: the main worktree (`main`) and every linked worktree (git's own
worktree name) are discovered from `git worktree list`. A model inside the main checkout is
followed into each checkout at the same path. `dr farm sync` and `dr farm pull` act on the main
checkout. The user farm records paths outside its folder as absolute paths.

A `dr-farm-v1` farm (one entry per checkout, with `source` and `branch`) is still read, with a
notice on stderr, but nothing writes to it until it is migrated:

```bash
dr farm migrate            # preview: projects, the checkout each v1 entry becomes, dropped names
dr farm migrate --apply    # write dr-farm-v2 (and commit it in a folder farm's git repository)
```

Entries are grouped by repository; the entry whose `source` is the main checkout names the
project (else the main checkout's folder name in kebab case does). Every other entry's name is
dropped, not kept as an alias, so fix scripts that use them first. A second run changes nothing.

## Exit Codes

All farm commands follow the standard exit code convention:

- **0** — Success: operation completed successfully
- **1** — Issues found: validation/sync had warnings but continued
- **2** — Error: fatal error that prevented operation

JSON output includes a `code` field that mirrors the exit code.

## Flags Summary

### All Subcommands

- `--format json` — Output structured JSON instead of human-readable text

### `dr farm add`

```bash
dr farm add [name] [--codebase <path>] [--remote <url>] [--model <path>] [--new-model] [--format json]
```

A codebase in git is its repository's project: a path inside a linked worktree resolves to the
main checkout, so adding it finds the project that already holds the repository (`created:
false`, nothing written) or adds the repository under its main checkout (`resolved_from` names
the path given). Without `[name]` the project is named after the main checkout's folder in kebab
case; a name another repository already holds is refused, and the error names the explicit-name
call.

Registers a project. Before scaffolding `<name>-model`, the command looks for a model the
codebase already carries, in this order: `<codebase>/documentation-robotics/model/manifest.yaml`,
`<codebase>/model/manifest.yaml`, then `<codebase>/manifest.yaml`. A model found there is
**adopted in place**: `farm.yaml` records its path relative to the farm root (a sibling checkout
yields something like `../heimdall/documentation-robotics/model`), nothing is created, and every
other farm command reads and writes that model where it is.

Options:

- `--codebase <path>` — Codebase folder, relative to the farm root (defaults to `<name>`; may lie outside the farm root unless `--remote` is used). In the user farm it is relative to the working directory and recorded absolute; there a repository without a model has `documentation-robotics/model` recorded (created by `dr init`), and `--remote` and `--new-model` are refused
- `--remote <url>` — Clone the repository to the codebase path first (a clone that self-hosts a model is adopted too)
- `--model <path>` — Register the model at this path (relative to the farm root, resolved with the same lookup order) instead of detecting or scaffolding one; an error if no model is there
- `--new-model` — Always scaffold a fresh `<name>-model`, even when the codebase holds a model (a warning says the codebase's own model is ignored)
- `--format json` — Adds `model_adopted` (true when an existing model was registered), the absolute `model_path`, and, with `--new-model`, `ignored_model` plus `warning`

### `dr farm remove`

```bash
dr farm remove <name> [--delete-model] [--format json]
```

Deregisters a project. `--delete-model` deletes only a model folder the farm scaffolded for
itself inside the farm root. An adopted model (outside the farm root, or inside the project's own
codebase) is never deleted: the project is removed from `farm.yaml`, the JSON result carries
`modelDeleted: false` and a `model_kept_reason`, and text mode warns on stderr.

### `dr farm status`

```bash
dr farm status [--format json]
```

Shows registered projects and pending changes status.

- `--format json` — Includes `has_pending_changes`, `last_sync_commit`, `current_commit` for each project
- A project whose codebase folder cannot be read is reported with `codebase_error`; one whose
  `.farm-sync.yaml` cannot be parsed with `sync_state_error`. In either case `has_pending_changes`
  is omitted, the command warns on stderr (text mode) and exits 1.

### `dr farm validate`

```bash
dr farm validate [options]
```

Options:

- `--format json` — Structured validation results
- `--project <name>` — Validate single project
- `--quiet` — Suppress non-error output
- `--output <path>` — Write report to file (JSON or Markdown)

### `dr farm pull`

```bash
dr farm pull [options]
```

Options:

- `--format json` — Structured pull results
- `--project <name>` — Pull single project
- `--verbose` — Show per-project details

### `dr farm sync`

```bash
dr farm sync [options]
```

Options:

- `--format json` — Structured sync results
- `--project <name>` — Sync single project
- `--verbose` — Show per-project details
- `--dry-run` — Preview without pulling or recording the sync
- `--force` — Retired (a warning): sync stages nothing, so there is nothing to force
- `--output <path>` — Write JSON report to file (`.json` only; any other extension is rejected before the sync runs)
- `--auto-commit` — Retired (a warning): sync stages and commits nothing
- `--concurrency <n>` — Process up to N projects in parallel (default: 1)

Sync pulls each project's main checkout, records the commit in the project's `.farm-sync.yaml`
and reports the files that changed since the last sync. It stages no changeset: a changeset per
project is the codebase's own as-built record, which `codebase_extract` writes. Each project that
changed carries `next` in the report, `{ "tool": "codebase_extract", "since": <the previous sync
commit>, "project": <name> }`. Run that in the project and interpret its cards. How a farm
summarises changes across its projects, and how they relate (cross-model references), is the
milestone "Changes planned across farm projects".

## Cron Job Examples

### Daily Farm Validation

```bash
#!/bin/bash
# /usr/local/bin/farm-daily-validate.sh

set -e

FARM_ROOT="/opt/architecture-farm"
REPORT_DIR="/var/log/farm-reports"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)

cd "$FARM_ROOT"

# Run validation and save report
dr farm validate \
  --format json \
  --output "$REPORT_DIR/validation_${TIMESTAMP}.json"

echo "Farm validation completed: $REPORT_DIR/validation_${TIMESTAMP}.json"
```

### Hourly Farm Sync

```bash
#!/bin/bash
# /usr/local/bin/farm-hourly-sync.sh

set -e

FARM_ROOT="/opt/architecture-farm"
LOG_FILE="/var/log/farm-sync.log"

cd "$FARM_ROOT"

# Sync all projects with concurrency
# Retry on failure (common in CI environments)
dr farm sync \
  --format json \
  --concurrency 4 \
  2>&1 | tee -a "$LOG_FILE"

exit_code=${PIPESTATUS[0]}

if [ $exit_code -eq 0 ]; then
  echo "[$(date)] Farm sync successful" >> "$LOG_FILE"
elif [ $exit_code -eq 1 ]; then
  echo "[$(date)] Farm sync completed with warnings" >> "$LOG_FILE"
else
  echo "[$(date)] Farm sync failed (exit code: $exit_code)" >> "$LOG_FILE"
  exit $exit_code
fi
```

### Crontab Configuration

```crontab
# Daily farm validation at 2 AM
0 2 * * * /usr/local/bin/farm-daily-validate.sh

# Hourly farm sync (during business hours: 9 AM - 6 PM)
0 9-17 * * 1-5 /usr/local/bin/farm-hourly-sync.sh

# Weekly status check on Monday morning
0 6 * * 1 cd /opt/architecture-farm && dr farm status --format json > /var/log/farm-status.json
```

## CI/CD Pipeline Examples

### GitHub Actions Workflow

```yaml
name: Farm Sync and Validate

on:
  schedule:
    # Run every 4 hours
    - cron: "0 */4 * * *"
  workflow_dispatch:

jobs:
  farm-sync:
    runs-on: ubuntu-latest

    steps:
      - name: Checkout farm repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "20"

      - name: Install CLI
        run: |
          npm install -g @architecture-robotics/cli

      - name: Run Farm Sync
        run: |
          dr farm sync \
            --format json \
                      --concurrency 4 \
            --output sync-report.json
        continue-on-error: true

      - name: Upload Sync Report
        uses: actions/upload-artifact@v4
        if: always()
        with:
          name: sync-report
          path: sync-report.json

      - name: Validate Farm
        run: |
          dr farm validate \
            --format json \
            --output validation-report.json
        continue-on-error: true

      - name: Upload Validation Report
        uses: actions/upload-artifact@v4
        if: always()
        with:
          name: validation-report
          path: validation-report.json

      - name: Comment on PR (if applicable)
        if: github.event_name == 'pull_request'
        uses: actions/github-script@v7
        with:
          script: |
            const fs = require('fs');
            const syncReport = JSON.parse(fs.readFileSync('sync-report.json', 'utf8'));
            const validationReport = JSON.parse(fs.readFileSync('validation-report.json', 'utf8'));

            const message = `## Farm Status Update

            **Sync Results**: ${syncReport.synced}/${syncReport.projects.length} projects synced
            **Validation**: ${validationReport.all_valid ? '✅ All valid' : '❌ Validation issues found'}

            [View detailed reports in artifacts](https://github.com/${{ github.repository }}/actions/runs/${{ github.run_id }})
            `;

            github.rest.issues.createComment({
              issue_number: context.issue.number,
              owner: context.repo.owner,
              repo: context.repo.repo,
              body: message
            });

  farm-status:
    runs-on: ubuntu-latest

    steps:
      - name: Checkout farm repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "20"

      - name: Install CLI
        run: npm install -g @architecture-robotics/cli

      - name: Check Farm Status
        run: |
          STATUS=$(dr farm status --format json)
          echo "$STATUS" | jq .
```

### GitLab CI Pipeline

```yaml
farm-automation:
  stage: sync
  image: node:20-alpine

  script:
    # Install CLI
    - npm install -g @architecture-robotics/cli

    # Sync and capture exit code
    - |
      dr farm sync \
        --format json \
              --concurrency 4 \
        --output sync-report.json
      SYNC_STATUS=$?

    # Validate and capture exit code
    - |
      dr farm validate \
        --format json \
        --output validation-report.json
      VALIDATE_STATUS=$?

    # Check exit codes (both commands allow warnings: exit code 1)
    - |
      if [ $SYNC_STATUS -ne 0 ] && [ $SYNC_STATUS -ne 1 ]; then
        echo "Farm sync failed with exit code $SYNC_STATUS"
        exit $SYNC_STATUS
      fi
      if [ $VALIDATE_STATUS -ne 0 ] && [ $VALIDATE_STATUS -ne 1 ]; then
        echo "Farm validation failed with exit code $VALIDATE_STATUS"
        exit $VALIDATE_STATUS
      fi

  artifacts:
    paths:
      - sync-report.json
      - validation-report.json
    reports:
      dotenv: farm-status.env

  only:
    - schedules
    - web

farm-status-webhook:
  stage: notify
  image: alpine:latest

  script:
    - |
      # Send status to monitoring system
      curl -X POST https://monitoring.example.com/farm-status \
        -H "Content-Type: application/json" \
        -d @sync-report.json

  dependencies:
    - farm-automation
```

## JSON Output Formats

### `dr farm status --format json`

```json
{
  "status": "ok",
  "code": 0,
  "farm": {
    "name": "Main Architecture Farm",
    "path": "/opt/architecture-farm",
    "created": "2024-01-15T10:30:00Z",
    "modified": "2024-09-02T15:45:30Z",
    "platform_view": false
  },
  "projects": [
    {
      "name": "auth-service",
      "source": "services/auth-service",
      "model": "auth-service-model",
      "remote": "https://github.com/org/auth-service.git",
      "last_sync_commit": "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
      "current_commit": "0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e",
      "has_pending_changes": true
    }
  ],
  "project_count": 1
}
```

When a project cannot be checked, `status` is `"error"`, `code` is `1` and the command exits 1.
The affected entry carries `codebase_error` (codebase folder missing or HEAD unreadable) or
`sync_state_error` (`.farm-sync.yaml` present but unreadable) instead of `has_pending_changes`:

```json
{
  "name": "auth-service",
  "source": "services/auth-service",
  "model": "auth-service-model",
  "last_sync_commit": "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
  "codebase_error": "Codebase directory not found: services/auth-service"
}
```

### `dr farm validate --format json`

```json
{
  "status": "ok",
  "projects": [
    {
      "name": "auth-service",
      "valid": true,
      "errors": 0,
      "warnings": 2
    }
  ],
  "all_valid": true,
  "output": "/opt/architecture-farm/validation-report.json"
}
```

### `dr farm sync --format json`

```json
{
  "status": "ok",
  "code": 0,
  "projects": [
    {
      "project": "auth-service",
      "status": "success",
      "filesChanged": {
        "added": ["src/new-endpoint.ts"],
        "modified": ["src/auth-handler.ts"],
        "deleted": []
      },
      "ambiguities": 0,
      "commitsBefore": "a1b2c3d",
      "commitsAfter": "x9y8z7w",
      "next": { "tool": "codebase_extract", "since": "a1b2c3d4e5f6...", "project": "auth-service" }
    }
  ],
  "synced": 1,
  "failed": 0
}
```

`ambiguities` counts changed files that more than one element's source references name: leads for
the agent reading the extract, never a reason to skip a file. `next` is absent when nothing changed.

### `dr farm add --format json`

```json
{
  "status": "ok",
  "project": "auth-service",
  "repository": "../auth-service",
  "created": true,
  "farm": "/repos/farm/farm.yaml",
  "model": "../auth-service/documentation-robotics/model",
  "model_path": "/repos/auth-service/documentation-robotics/model",
  "model_adopted": true,
  "git_committed": true
}
```

With `--new-model` on a codebase that holds a model, `model_adopted` is `false`, `model` is
`<name>-model`, and `ignored_model` names the model that was left alone (its text appears in
`warning`).

## Monitoring and Alerting

### Parse Exit Codes in Scripts

```bash
#!/bin/bash

dr farm sync --format json

EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ]; then
  echo "✅ Farm sync successful"
elif [ $EXIT_CODE -eq 1 ]; then
  echo "⚠️ Farm sync completed with warnings"
  exit 1  # Treat as warning, not failure
elif [ $EXIT_CODE -eq 2 ]; then
  echo "❌ Farm sync failed"
  # Send alert to monitoring system
  curl -X POST https://alerting.example.com/incident \
    -H "Content-Type: application/json" \
    -d '{"severity":"critical","service":"farm-sync"}'
  exit 2
fi
```

### Monitor Changeset Backlog

```bash
#!/bin/bash

REPORT=$(dr farm status --format json)

PENDING=$(echo "$REPORT" | jq '[.projects[] | select(.hasPendingChanges == true)] | length')

if [ "$PENDING" -gt 0 ]; then
  echo "⚠️ $PENDING projects have pending changes"
  # Send warning to monitoring
fi
```

## Best Practices

1. **Treat the sync report as a to-do list**: run `codebase_extract` with `since` from each project's `next`
2. **Start with `--concurrency 1`** and gradually increase based on your farm size
3. **Monitor exit codes** in CI pipelines — use them to trigger downstream actions
4. **Save JSON reports** to version control or logging systems for audit trails
5. **Run validation separately** from sync to catch issues early
6. **Test with `--dry-run`** before scheduling a sync on a production farm
7. **Use `--verbose` in CI** for detailed logs if something fails
8. **Set reasonable timeouts** for cron jobs to prevent overlapping runs

## Troubleshooting

### Exit Code 1 (Issues Found)

- Check `code` field in JSON output
- Review validation or sync details in the projects array
- Use `--verbose` to see per-project details

### Exit Code 2 (Error)

- Check error message in JSON output
- Verify farm directory is accessible
- Ensure all referenced models exist
- Check git permissions for pull/sync operations

### Concurrency Issues

If using high concurrency (`--concurrency > 4`):

- Ensure your system has sufficient file descriptors: `ulimit -n`
- Monitor disk I/O during peak operations
- Consider staggering multiple farm operations

### Memory Usage

For very large farms (50+ projects):

- Process projects in batches using `--project` flag
- Use `--concurrency 2-4` instead of higher numbers
- Monitor memory usage during sync operations
