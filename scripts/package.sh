#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
v=$(node -p "require('./package.json').version")
[[ "$v" == "$(node -p "require('./orca-plugin.json').version")" && "${1:-v$v}" == "v$v" ]]
grep -Fq "\"telemetry.sdk.version\": \"$v\"" src/config.ts
name=orca-otel-plugin
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/$name/plugin" "$tmp/$name/scripts" dist
cp -R src orca-plugin.json "$tmp/$name/plugin/"
cp scripts/cli.mjs scripts/install.mjs "$tmp/$name/scripts/"
cp README.md "$tmp/$name/"
cp scripts/install-release.sh dist/install-release.sh
cp scripts/install.sh dist/install.sh
tar -czf "dist/$name-v$v.tar.gz" -C "$tmp" "$name"
cd dist
cp "$name-v$v.tar.gz" "$name.tar.gz"
function checksum_files() {
 if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}
for asset in "$name-v$v.tar.gz" "$name.tar.gz"; do checksum_files "$asset" > "$asset.sha256"; done
checksum_files install.sh install-release.sh "$name-v$v.tar.gz" "$name-v$v.tar.gz.sha256" "$name.tar.gz" "$name.tar.gz.sha256" > SHA256SUMS
