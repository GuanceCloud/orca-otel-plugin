# Orca Telemetry

A native TypeScript trusted worker for Orca Desktop 1.4.299 or newer. It observes **Orca pane activity**. A confirmed working-to-done interval produces one independent orchestration root and one duration measurement. A pane can serve Chat, Bot or Worker. The event does not identify which role it serves. This plugin cannot count user turns, infer dispatch parentage or observe provider execution.

## Install

The Unix installers require a running local Orca desktop with plugins turned on, Node 24, Bash, curl, tar and sha256sum or shasum. The archive contains portable TypeScript. Linux x64 was exercised. The macOS CLI lookup is tested with fixtures only. ARM64 and macOS desktop installs have not been verified. Windows, remote hosts and headless servers are unsupported. The installer and Connector resolve ORCA_CLI_COMMAND as one executable path or command name. An invalid override is an error. Without it Linux looks up only `orca-ide` and macOS looks up `orca`. Linux rejects the system screen reader at /usr/bin/orca and links to it. An explicit IDE shim named orca is supported. Use a trusted release and a trusted network. The adjacent SHA-256 file detects corruption but does not authenticate a compromised server.

Set `GTRACE_ENDPOINT` to the base URL of your OTLP endpoint and `GTRACE_TOKEN` to your access token. Run the installer from the release directory with the archive and its matching `.sha256` file.

```bash
bash install-release.sh ./orca-otel-plugin.tar.gz --type gtrace \
  --endpoint "$GTRACE_ENDPOINT" --x-token "$GTRACE_TOKEN" \
  --tag env=prod --tag agent_id=example --tag agent_name=orca
```

Orca requires approval for **Orca Telemetry**. Review the source, the trusted worker's local user privileges and the agent:read grant for agent.status.changed. Installer exit 3 means review is required. The Connector may wrap this as exit 1 with the child exit status and consent prompt. After review, repeat the same command with `--approve <fingerprint>` from Orca. Never reuse approval for different files. An unattended connector cannot grant this approval. Complete the approved install locally before repeating the connector command. No telemetry configuration is written on refusal. The host copies files from a stable content-addressed source directory. Code changes may need new consent. The installer never turns on the plugin system.

Use the Connector agent `orca` with the [plugin repository](https://github.com/GuanceCloud/orca-otel-plugin). The shell entry points in scripts/ are shipped at the asset root.

- GitHub uses install-release.sh with latest or a positional version such as v0.1.0. ORCA_OTEL_GITHUB_RELEASE_BASE selects a release asset directory, including a pinned releases/download/tag URL. Otherwise OSS_ENDPOINT takes precedence over the default GitHub URL.
- OSS uses install.sh and OSS_ENDPOINT pointing at the static root or its agent_plugins directory. The resolved directory is `<static-base>/agent_plugins/orca-otel-plugin/`. With install-release.sh an explicit ORCA_OTEL_GITHUB_RELEASE_BASE wins over OSS_ENDPOINT, including when the first argument is latest.
- Both accept a GitHub root ending in /releases or /releases/latest/download and select the requested version. A directory ending in /releases/download/TAG stays pinned, even for latest. Pass --oss-endpoint URL after the version to override both environment variables for one download. Local archives bypass all download roots.
- Both take `latest --type gtrace --endpoint URL --x-token TOKEN --tag KEY=VALUE` with repeatable tags. There is no profile or variant. Avoid recording arguments in shell history or logs. The token can be visible to local process inspectors.
- Update with `latest --no-config` to leave the file untouched. To merge settings, omit --no-config and pass only the overrides. Choose --disable or --enable for the telemetry switch. Inspect with `obs-agent-connector status orca`. Host status disabled may require fresh approval to enable even when needsReconsent is false. The Connector reports the host state separately from the telemetry switch. The installer restarts only this worker after writing settings.

For a pinned GitHub install, download and review the script first. Compare its digest with a trusted copy of SHA256SUMS. In a shell with GTRACE_ENDPOINT and GTRACE_TOKEN set, run:

```bash
unset OSS_ENDPOINT ORCA_OTEL_GITHUB_RELEASE_BASE
base=https://github.com/GuanceCloud/orca-otel-plugin/releases/download/v0.1.0
curl -fsSL "$base/install-release.sh" -o install-release.sh
bash install-release.sh v0.1.0 --type gtrace --endpoint "$GTRACE_ENDPOINT" \
  --x-token "$GTRACE_TOKEN" --tag env=prod --tag agent_name=orca
```

For upgrades, choose one source. The static example requires an existing mirror with the same assets.

```bash
bash install-release.sh latest --no-config
bash install.sh v0.1.0 --oss-endpoint "$STATIC_BASE" --no-config
```

## Removal and retained data

These commands remove Orca Telemetry. The table describes the remaining files under ~/.config/orca-otel-plugin on the host with Connector edfef8e. The host owns its registry and installed files.

| Command | gtrace.json | activity.sqlite and sidecars | `source-<hash>` folders |
| --- | --- | --- | --- |
| obs-agent-connector remove orca | kept | kept | kept |
| obs-agent-connector remove orca --purge-config | removed | kept | kept |
| Installer --uninstall | kept | kept | removed |
| Installer --uninstall --purge | removed | removed | removed |

For full cleanup, keep Orca Desktop running. Use the following command even after Connector removal or a declined first install. The script checks the host list, refuses ambiguous or development entries and verifies any uninstall. It removes the SQLite database, -wal, -shm and -journal files, configuration, and content-addressed source directories. Other files remain.

```bash
bash install-release.sh ./orca-otel-plugin.tar.gz --uninstall --purge
```

Ordinary removal can resume retained uploads on reinstall. A new installer-created configuration gets a fresh local queueId. Changing the endpoint or X-Token through the installer also rotates this ID. Pending jobs and open windows are scoped by a local SHA-256 digest of queueId, the two destination URLs and sorted configured headers. Changing only X-Token in the file also isolates pending data. Restart this worker after manual changes. Old unscoped jobs cannot be retried by this version. Restoring an old configuration can re-enable its queue before expiry. Manual configurations without queueId share a scope for identical URLs and headers. Changing only resource tags does not isolate data. **Purge before switching tenants**, particularly before editing headers manually. No queue identifier is exported. In-flight requests may complete against the original endpoint. Old queue entries expire during normal pruning after seven days.

## Configuration and privacy

The only runtime configuration is `~/.config/orca-otel-plugin/gtrace.json` on the host. No environment credentials, conversation history or provider files are read. Missing, invalid or disabled configuration prevents activation. A fresh GTrace install enables reporting and disables content capture. Use HTTPS for remote endpoints. For a local standard OTLP HTTP collector, set the following values and omit GTrace credentials.

```json
{
  "enabled": true,
  "endpoint": "http://127.0.0.1:4318",
  "tracePath": "v1/traces",
  "metricsPath": "v1/metrics",
  "headers": {},
  "resourceAttributes": {"env": "test"},
  "timeoutMs": 2500,
  "captureContent": "none"
}
```

GTrace defaults to v1/write/otel-llm and v1/write/otel-metrics, X-Token from --x-token and To-Headless set to true. Path overrides are relative to the configured endpoint. Restart this plugin after manual edits. Configuration is private to the OS account and shared across Orca profiles in that HOME. Retry uses the current headers and resource labels within a queue.

Content capture is always off. Unknown config keys survive upgrades. Only env, agent_id, agent_name, region, team, project, service.namespace and deployment.environment.name may pass from configured tags to resources. Use stable, non-sensitive labels up to 96 letters, digits, periods, underscores, spaces or hyphens. Other tags are retained locally. No dynamic identifiers appear in metrics.

## Signals

Filter on `orca.layer=orchestration` and `agent_runtime=orca`. The invoke_agent root represents observed activity, tagged orca.scope=pane_activity. It has no parent or execution children. Do not add this workflow to execution-layer request totals. gen_ai.workflow.duration is a DELTA histogram in seconds derived from the same interval. Its point attributes are final_status and status. The trace-only orca.activity.id is a SHA-256 fingerprint, independent of any session or turn ID.

| Host outcome | final_status | Span status | Metric status |
| --- | --- | --- | --- |
| success | completed | ok | completed |
| failure | completed | error | error |
| cancellation, interruption | cancelled | error | error |
| absent, unconfirmed, superseded | omitted | omitted | omitted |

Failures and cancellations carry bounded error.type values. Waiting and blocked time is included. Missing starts, stale events and unconfirmed finishes can cause undercounting. Missed transitions can merge activity on a reused pane. See [evidence and limitations](docs/product-research.md).

## Development

Use a disposable HOME with separate XDG directories and no inherited credentials. Node 24 runs TypeScript tests directly. The only npm dependencies are development dependencies. Obtain Orca types from the target host.

```bash
cli="${ORCA_CLI_COMMAND:-orca-ide}" # Linux. Use orca on macOS.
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

Inspect and load the packaged plugin directory. A checkout with node_modules contains symlinks that Orca rejects. For host smoke testing, use an isolated desktop, a loopback receiver and the packaged folder with plugin dev load, manual approval, plugin dev emit and plugin dev unload. Do not run synthetic events against a personal profile. Packaging creates versioned and generic archives, SHA-256 files, both shell installers and SHA256SUMS in dist/. No publication is performed.
