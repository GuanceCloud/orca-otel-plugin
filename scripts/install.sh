#!/usr/bin/env bash
set -euo pipefail
umask 077
# OSS entry. Connector supplies OSS_ENDPOINT.
export OSS_ENDPOINT="${OSS_ENDPOINT:-https://static.guance.com/agent_plugins}"
name=orca-otel-plugin
version=latest
if [[ $# -gt 0 && $1 != -* ]]; then version=$1; shift; fi
case "${1:-}" in
 -h|--help) echo 'Usage: bash installer [latest|vX.Y.Z|archive.tar.gz] [--type gtrace] [--endpoint URL] [--x-token VALUE] [--tag KEY=VALUE] [--no-config] [--approve FINGERPRINT] [--enable|--disable|--uninstall [--purge]]'; exit 0 ;;
esac
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if [[ -f "$version" && "$version" == *.tar.gz ]]; then
  archive="$(cd "$(dirname "$version")" && pwd)/$(basename "$version")"
  version=latest
else
  asset="$name.tar.gz"
  path=releases/latest/download
  if [[ "$version" != latest ]]; then
    [[ "$version" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || { echo 'Invalid version' >&2; exit 1; }
    version="v${version#v}"
    asset="$name-$version.tar.gz"
    path="releases/download/$version"
  fi
  if [[ -n "${OSS_ENDPOINT:-}" ]]; then
    base="${OSS_ENDPOINT%/}"
    base="${base%/$name}"
    base="${base%/agent_plugins}"
    base="$base/agent_plugins/$name"
  else
    base="${ORCA_OTEL_GITHUB_RELEASE_BASE:-https://github.com/GuanceCloud/$name/$path}"
    if [[ "$version" != latest && "$base" == */releases/latest/download ]]; then base="${base%/releases/latest/download}/$path"; fi
  fi
  archive="$tmp/$asset"
  for suffix in '' .sha256; do
    curl -fsSL --max-time 90 --proto '=https,http' "${base%/}/$asset$suffix" -o "$archive$suffix" 2>/dev/null || {
      status=$?
      echo "Failed to download $asset$suffix (curl exit $status). Check the release version and network connection." >&2
      exit "$status"
    }
  done
fi
expected=$(awk -v file="$(basename "$archive")" '$2==file || $2=="*"file {print $1;exit}' "$archive.sha256")
if command -v sha256sum >/dev/null; then actual=$(sha256sum "$archive"); else actual=$(shasum -a 256 "$archive"); fi
[[ -n "$expected" && "$expected" == "${actual%% *}" ]] || { echo 'Checksum verification failed' >&2; exit 1; }
tar -xzf "$archive" -C "$tmp"
node "$tmp/$name/scripts/install.mjs" "$version" "$@"
