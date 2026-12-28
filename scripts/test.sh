#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -m700 "$tmp/run" "$tmp/tmp"
env -i HOME="$tmp" XDG_CONFIG_HOME="$tmp/config" XDG_DATA_HOME="$tmp/data" \
  XDG_RUNTIME_DIR="$tmp/run" XDG_CACHE_HOME="$tmp/cache" CODEX_HOME="$tmp/empty" \
  ORCA_USER_DATA_PATH="$tmp/orca" XDG_STATE_HOME="$tmp/state" CLAUDE_CONFIG_DIR="$tmp/claude" \
  ORCA_USER_DATA_DIR="$tmp/orca" TMPDIR="$tmp/tmp" \
  PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" node --test tests/*.mjs
