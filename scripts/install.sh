#!/usr/bin/env bash
set -euo pipefail
umask 077
# OSS entry. Connector supplies OSS_ENDPOINT.
export OSS_ENDPOINT="${OSS_ENDPOINT:-https://static.guance.com/agent_plugins}"
name=orca-otel-plugin
version=latest
if [[ $# -gt 0 && $1 != -* ]]; then version=$1; shift; fi
# Keep option values (including tokens) opaque while extracting the download root.
remaining=$#
while (( remaining > 0 )); do
  arg=$1
  shift
  remaining=$((remaining - 1))
  case "$arg" in
    -h|--help)
      cat <<'HELP'
Usage: bash installer [latest|vX.Y.Z|X.Y.Z|archive.tar.gz] [--oss-endpoint URL]
  [--type gtrace] [--endpoint URL] [--x-token VALUE] [--tag KEY=VALUE]...
  [--no-config] [--approve FINGERPRINT] [--enable|--disable|--uninstall [--purge]]
Use Node 24 and a running Orca Desktop on Linux or macOS. Set ORCA_CLI_COMMAND to the IDE CLI if needed.
install-release.sh uses ORCA_OTEL_GITHUB_RELEASE_BASE, then OSS_ENDPOINT, then GitHub.
install.sh uses OSS_ENDPOINT or the default static server. --oss-endpoint overrides both variables.
Use a static root, agent_plugins directory or GitHub releases root. Local archives require a sibling .sha256.
Exit 3 requires manual review. Use --no-config alone for updates that preserve all configuration bytes.
HELP
      exit 0 ;;
    --oss-endpoint|--oss-endpoint=*)
      if [[ "$arg" == --oss-endpoint ]]; then
        (( remaining > 0 )) || { echo 'Missing download root' >&2; exit 1; }
        root=$1
        shift
        remaining=$((remaining - 1))
      else
        root=${arg#*=}
      fi
      [[ "$root" == http://?* || "$root" == https://?* ]] || { echo 'Invalid download root' >&2; exit 1; }
      OSS_ENDPOINT=$root
      unset ORCA_OTEL_GITHUB_RELEASE_BASE ;;
    --type|--endpoint|--x-token|--tag|--approve)
      (( remaining > 0 )) || { echo 'Missing option value' >&2; exit 1; }
      set -- "$@" "$arg" "$1"
      shift
      remaining=$((remaining - 1)) ;;
    *) set -- "$@" "$arg" ;;
  esac
done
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
    case "$base" in
      */releases|*/releases/latest/download|*/releases/download/*) ;;
      *)
        base="${base%/$name}"
        base="${base%/agent_plugins}"
        base="$base/agent_plugins/$name" ;;
    esac
  else
    base="${ORCA_OTEL_GITHUB_RELEASE_BASE:-https://github.com/GuanceCloud/$name/$path}"
  fi
  base=${base%/}
  case "$base" in
    */releases) base="${base%/releases}/$path" ;;
    */releases/latest/download) base="${base%/releases/latest/download}/$path" ;;
  esac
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
