# Orca Telemetry

Orca Telemetry is a standalone trusted worker for Orca Desktop. It listens only to
`agent.status.changed` events. Each confirmed `working` to `done` interval on a pane
produces one independent orchestration span and one duration measurement over
OTLP/HTTP (Protobuf).

Chat, Bot and Worker panes expose the same status events. The plugin cannot tell
their roles apart, infer parentage or count user turns. It collects no prompts,
transcripts, model calls, tool calls or token counts.

## Install on a local desktop

Start Orca Desktop 1.4.299 or later and turn on **Settings > Plugins**. Keep it
running for installation, updates and removal. You need the matching IDE CLI,
Node.js 24, Bash, curl, tar and either `sha256sum` or `shasum`. No npm install is
needed to use the release.

Linux x64 has been tested with Orca Desktop. Only CLI lookup has been simulated
for macOS. Desktop installation on macOS and ARM64 remains unverified. Windows,
remote hosts and headless servers are unsupported.

Use `orca-ide` on Linux and `orca` on macOS. On Linux, `/usr/bin/orca` is a
screen reader. The installer rejects that executable and its symlinks. If needed, export
`ORCA_CLI_COMMAND` as a single trusted executable path or command name without
arguments. An invalid override stops installation. Use the same Bash session
for the examples below.

```bash
case "$(uname -s)" in
  Linux)  cli=${ORCA_CLI_COMMAND:-orca-ide} ;;
  Darwin) cli=${ORCA_CLI_COMMAND:-orca} ;;
esac
"$cli" plugin list --json
```

### Download and verify v0.1.0

Run this in an empty directory. Check the installer and archive against a trusted
copy of `SHA256SUMS` before running any downloaded code. A checksum from the same
server can detect corruption but cannot establish authenticity.

```bash
(
  set -e
  base=https://github.com/GuanceCloud/orca-otel-plugin/releases/download/v0.1.0
  for file in install-release.sh install.sh orca-otel-plugin-v0.1.0.tar.gz \
              orca-otel-plugin-v0.1.0.tar.gz.sha256 SHA256SUMS; do
    curl -fsSL "$base/$file" -o "$file"
  done
  if command -v sha256sum >/dev/null; then
    sha256sum -c --ignore-missing SHA256SUMS
  else
    grep -E '  (install(-release)?\.sh|orca-otel-plugin-v0\.1\.0\.tar\.gz(\.sha256)?)$' SHA256SUMS |
      shasum -a 256 -c
  fi
)
```

Continue only if all four files pass. Review the scripts and the worker code.
Keep the archive and its matching `.sha256` together. Both installers verify the
archive before extraction. A local archive bypasses all download settings.

### Configure and approve

For an endpoint using the default paths below, set `GTRACE_ENDPOINT` to its HTTPS
base URL and `GTRACE_TOKEN` to your token privately. Avoid shell tracing and
logging. Local processes may see command arguments. These variables supply the
installer arguments only. For a standard local collector, use the
[configuration example](#configuration) instead.

```bash
archive=./orca-otel-plugin-v0.1.0.tar.gz
bash install-release.sh "$archive" --type gtrace \
  --endpoint "${GTRACE_ENDPOINT:?Set the endpoint}" --x-token "${GTRACE_TOKEN:?Set the token}" \
  --tag env=prod --tag agent_name=orca
```

On first install, exit code **3** means Orca needs approval. Review the fingerprint,
version and requested access. The trusted worker runs with your OS account's
privileges and requests `agent:read` for status changes. If you approve, repeat
the same installer command with `--approve FINGERPRINT` appended, replacing
`FINGERPRINT` with the exact value Orca displayed. Changed files or permissions
can require fresh approval. Declining leaves the runtime configuration untouched.

### Verify the installation

```bash
"$cli" plugin list --json
```

Look for **Orca Telemetry** in `result.plugins` with `pluginKey`
`local.guance-gtrace` and the expected version.

| Host status                         | What to check                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `idle` or `running`                 | The plugin is enabled. An idle worker can start on the next event.                                                |
| `pending` or `needsReconsent: true` | Review the current approval request.                                                                              |
| `disabled`                          | Run `"$cli" plugin enable local.guance-gtrace` and follow the approval prompt, even if `needsReconsent` is false. |
| `errored` or `invalid`              | Check the plugin details in Orca and verify the installed files and host version.                                 |

The host status alone cannot confirm collection or delivery. Check that
`enabled` is true in the configuration, then confirm both [signals](#signals)
at the receiver after a pane completes an activity.

## Configuration

The worker reads only `~/.config/orca-otel-plugin/gtrace.json` for settings.
Orca profiles sharing a home directory share this file. Keep it private.
A missing file, invalid JSON, invalid endpoint or any value other than
`enabled: true` prevents collection. Content capture is always off.

- `--type gtrace` selects the only supported type. A fresh configuration enables
  collection and sets the `To-Headless` header to `true`.
- `--endpoint` takes an HTTP(S) base URL without credentials, query or fragment.
  Use HTTPS remotely. The default paths are `v1/write/otel-llm` and
  `v1/write/otel-metrics`. Set `tracePath` and `metricsPath` relative to the base.
- `--x-token` sets the `X-Token` header. Repeat `--tag KEY=VALUE` to merge resource
  attributes. Only `env`, `agent_id`, `agent_name`, `region`, `team`, `project`,
  `service.namespace` and `deployment.environment.name` can be exported. Use
  non-sensitive values of up to 96 letters, digits, periods, underscores,
  spaces or hyphens.
- `--enable` and `--disable` control collection in this file. Orca manages
  host enablement separately. The installer restarts this worker after writing
  settings.

For a fresh installation with a local OTLP/HTTP collector, create the private
file above with the following contents and run
`bash install-release.sh ./orca-otel-plugin-v0.1.0.tar.gz --no-config`.
Follow the same approval procedure.

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:4318",
  "tracePath": "v1/traces",
  "metricsPath": "v1/metrics",
  "headers": {},
  "resourceAttributes": { "env": "test" },
  "timeoutMs": 2500,
  "captureContent": "none"
}
```

After manual edits, run `"$cli" plugin restart local.guance-gtrace`. The next
event starts the worker with the new settings.

## Upgrade or change settings

Use the verified **v0.1.0 release scripts** for these examples. The scripts in
this checkout of `main` lack `--oss-endpoint` and the full GitHub release root
handling shipped in v0.1.0.

```bash
unset OSS_ENDPOINT ORCA_OTEL_GITHUB_RELEASE_BASE
bash install-release.sh latest --no-config
```

Use `v0.1.0` instead of `latest` to pin the GitHub download. To use a trusted
static mirror, set `STATIC_BASE` to its root and run this alternative.

```bash
bash install.sh v0.1.0 --oss-endpoint "${STATIC_BASE:?Set the mirror root}" --no-config
```

The released `install-release.sh` uses `ORCA_OTEL_GITHUB_RELEASE_BASE`, then
`OSS_ENDPOINT`, then GitHub. The released `install.sh` uses `OSS_ENDPOINT` or its
default static server. For both, `--oss-endpoint` overrides these settings.
Static assets live under `<root>/agent_plugins/orca-otel-plugin/`. GitHub roots
ending in `/releases` or `/releases/latest/download` follow the requested version.
A URL ending in `/releases/download/TAG` stays pinned.

Use `--no-config` alone with the selected source to preserve every configuration
byte. Omit it to merge explicit overrides while keeping other settings and
unknown keys. For example, rerun the installed version's installer with
`--disable` to pause collection or `--enable` to resume it.

## Uninstall

Keep Orca Desktop running and choose **one** command from the release directory.

```bash
# Keep configuration and queued data for reinstallation.
bash install-release.sh ./orca-otel-plugin-v0.1.0.tar.gz --uninstall

# Also delete configuration and local activity data.
bash install-release.sh ./orca-otel-plugin-v0.1.0.tar.gz --uninstall --purge
```

Orca manages the installed copy and registry. The installer refuses ambiguous
or development entries. Both commands remove staged `source-<hash>` directories
under `~/.config/orca-otel-plugin/`, even if the plugin is already absent.
`--purge` also deletes `gtrace.json`, `activity.sqlite` and its `-wal`, `-shm`
and `-journal` files. Other files and downloaded assets remain.

**Purge before switching tenants.** Reinstalling with retained settings can
resume pending uploads. The queue is scoped by the local `queueId`, destination
URLs and headers. The installer rotates the ID when changing the endpoint or
token. Changing tags alone preserves the queue. Restoring old settings can
reactivate pending uploads until pruning after seven days. In-flight requests may
still complete at the original destination.

## Signals

Filter on `orca.layer=orchestration` and `agent_runtime=orca`. The `invoke_agent` root represents pane activity, tagged `orca.scope=pane_activity`. It has no parent or execution children. Do not add this workflow to execution-layer request totals. `gen_ai.workflow.duration` is a DELTA histogram in seconds derived from the same interval. Its point attributes are `final_status` and `status`. The trace-only `orca.activity.id` is a SHA-256 fingerprint, independent of any session or turn ID.

| Host outcome                    | final_status | Span status | Metric status |
| ------------------------------- | ------------ | ----------- | ------------- |
| success                         | completed    | ok          | completed     |
| failure                         | completed    | error       | error         |
| cancellation, interruption      | cancelled    | error       | error         |
| absent, unconfirmed, superseded | omitted      | omitted     | omitted       |

Failures and cancellations carry bounded `error.type` values. Waiting and blocked time is included. Missing starts, stale events and unconfirmed finishes can cause undercounting. Missed transitions can merge activity on a reused pane. See [evidence and limitations](docs/product-research.md).

## Development

Start with an empty environment, a disposable home directory, separate XDG and Orca data directories and no inherited credentials. Node 24 runs TypeScript tests directly. The only npm dependencies are development dependencies. The installer tests require `sha256sum`. Obtain Orca types from the target host.

```bash
case "$(uname -s)" in
  Linux)  cli=${ORCA_CLI_COMMAND:-orca-ide} ;;
  Darwin) cli=${ORCA_CLI_COMMAND:-orca} ;;
esac
"$cli" plugin types . --json
npm ci
npm run check
npm test
"$cli" plugin test . --json
"$cli" plugin check . --json
npm run package -- v0.1.0
(cd dist && sha256sum -c SHA256SUMS)
tmp=$(mktemp -d)
tar -xzf dist/orca-otel-plugin.tar.gz -C "$tmp"
"$cli" plugin validate "$tmp/orca-otel-plugin/plugin" --json
"$cli" plugin inspect "$tmp/orca-otel-plugin/plugin" --json
```

Use the extracted plugin for inspection because Orca rejects symlinks in
`node_modules`. Run synthetic events only on a disposable desktop with a
loopback receiver. Packaging writes both archives, checksums and the checkout's
installers to `dist/` without publishing anything.
