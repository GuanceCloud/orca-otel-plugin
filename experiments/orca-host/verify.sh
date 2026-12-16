#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
sha=b6a24704a9b6c1449045e8c37a91cd07b0c4f848
mkdir "$root/source" "$root/home"
while read -r hash file; do
  target="$root/source/$file"
  mkdir -p "$(dirname "$target")"
  if [[ -n ${1:-} ]]; then
    cp "$1/$file" "$target"
  else
    for attempt in 1 2 3; do
      if gh api -H "Accept: application/vnd.github.raw+json" "repos/stablyai/orca/contents/$file?ref=$sha" > "$target"; then
        break
      fi
      if [[ $attempt == 3 ]]; then exit 1; fi
    done
  fi
done < "$here/upstream.sha256"
cd "$root/source"
sha256sum -c "$here/upstream.sha256"
git apply --check "$here/orca.patch"
git apply "$here/orca.patch"
cp "$here/invocation.ts" src/main/codex/structured/
env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME="$root/home" \
  XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data" XDG_CACHE_HOME="$root/cache" \
  XDG_STATE_HOME="$root/state" ORCA_USER_DATA_DIR="$root/orca" ORCA_BACKGROUND_LAUNCH=1 \
  CODEX_HOME="$root/codex" CLAUDE_CONFIG_DIR="$root/claude" \
  node --test "$here/bridge.test.mjs" "$here/upstream.mjs"
