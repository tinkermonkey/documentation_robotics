#!/usr/bin/env bash
# Downloads and extracts the dr-viewer bundle for the CLI build.
# Skips the download if the correct version is already present.
#
# Every run works in its own mktemp folder (zip and extract folder together), removed when the
# script ends. Parallel worktrees on one machine each run this build, and they used to share
# /tmp/dr-viewer-extract-<version> and one zip path: a second extraction into the folder made
# unzip stop on its interactive "replace?" prompt (#2537).
#
# For tests only: DR_VIEWER_DOWNLOAD_URL replaces the release URL (a file:// URL works) and
# DR_VIEWER_DIR replaces the folder the bundle is installed into (cli/src/viewer).
set -euo pipefail

VIEWER_VERSION="0.26.0"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VIEWER_DIR="${DR_VIEWER_DIR:-$SCRIPT_DIR/../src/viewer}"
VERSION_FILE="$VIEWER_DIR/version.json"
DOWNLOAD_URL="${DR_VIEWER_DOWNLOAD_URL:-https://github.com/tinkermonkey/documentation_robotics_viewer/releases/download/v${VIEWER_VERSION}/dr-viewer-bundle-${VIEWER_VERSION}.zip}"

# Check if correct version already downloaded
if [ -f "$VERSION_FILE" ]; then
  installed=$(python3 -c "import json; print(json.load(open('$VERSION_FILE')).get('version',''))" 2>/dev/null || echo "")
  if [ "$installed" = "$VIEWER_VERSION" ]; then
    echo "  Viewer bundle v${VIEWER_VERSION} already present, skipping download"
    exit 0
  fi
fi

# One private folder per run, so no other build can touch what this one extracts.
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/dr-viewer-build.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT
TMP_ZIP="$WORK_DIR/dr-viewer-bundle-${VIEWER_VERSION}.zip"
TMP_EXTRACT="$WORK_DIR/extract"

echo "  Downloading dr-viewer-bundle v${VIEWER_VERSION}..."
if ! curl -fsSL "$DOWNLOAD_URL" -o "$TMP_ZIP"; then
  echo "  Could not download $DOWNLOAD_URL (offline, or a sandbox without network access?)." >&2
  echo "  Run \`npm run build:dist\` for a build without the viewer: it is all the unit tests need." >&2
  exit 1
fi

echo "  Extracting..."
mkdir -p "$TMP_EXTRACT"
# -o overwrites without asking, and stdin is closed: unzip must never wait for an answer.
if ! unzip -o -q "$TMP_ZIP" -d "$TMP_EXTRACT" < /dev/null; then
  echo "  Could not extract $TMP_ZIP: the download is not a valid zip." >&2
  exit 1
fi

# The zip contains a top-level dr-viewer-bundle/ directory — flatten it
if [ ! -d "$TMP_EXTRACT/dr-viewer-bundle" ]; then
  echo "  The viewer bundle has no dr-viewer-bundle/ folder: not the bundle the build expects." >&2
  exit 1
fi
rm -rf "$VIEWER_DIR"
mkdir -p "$(dirname "$VIEWER_DIR")"
mv "$TMP_EXTRACT/dr-viewer-bundle" "$VIEWER_DIR"

# Write version marker
echo "{\"version\":\"${VIEWER_VERSION}\"}" > "$VERSION_FILE"
echo "  Viewer bundle v${VIEWER_VERSION} ready"
