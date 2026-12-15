# Guance GTrace for Orca

A native TypeScript trusted worker for Orca Desktop 1.4.299 or newer. It observes **Orca pane activity**. A confirmed working-to-done interval produces one independent orchestration root and one duration measurement. A pane can serve Chat, Bot or Worker. The event does not identify which role it serves. This plugin cannot count user turns, infer dispatch parentage or observe provider execution.

## Install

The Unix installers require a running local Orca desktop with plugins turned on, Node 24, Bash, curl, tar and sha256sum or shasum. Linux x64 was exercised. Windows, remote hosts and headless servers are unsupported. Set ORCA_CLI_COMMAND to the absolute Orca CLI path if needed. Use a trusted release and a trusted network. The adjacent SHA-256 file detects corruption but does not authenticate a compromised server.

From a release asset directory, use the archive and its matching .sha256 file.

```bash
bash install-release.sh ./orca-otel-plugin.tar.gz --type gtrace \
  --endpoint https://llm-openway.guance.com --x-token "$GTRACE_TOKEN" \
  --tag env=prod --tag agent_id=example --tag agent_name=orca
```

Orca must approve **local.guance-gtrace**. Review the source, the trusted worker's local user privileges and the agent:read grant for agent.status.changed. Exit 3 means review is required. After review, repeat the same command with `--approve <fingerprint>` from Orca. Never reuse approval for different files. An unattended connector cannot grant this approval. Complete the approved install locally before repeating the connector command. No telemetry configuration is written on refusal. The host copies files from a stable content-addressed source directory. Code changes may need new consent. The installer never turns on the plugin system.

For releases, the Connector agent is `orca` and the repository is `GuanceCloud/orca-otel-plugin`. The shell entry points in scripts/ are shipped at the asset root.

- GitHub uses install-release.sh with latest or a positional version such as v0.1.0. ORCA_OTEL_GITHUB_RELEASE_BASE selects a release asset directory, including a pinned releases/download/tag URL.
- OSS uses install.sh and OSS_ENDPOINT pointing at the static root or its agent_plugins directory. The resolved directory is `<static-base>/agent_plugins/orca-otel-plugin/`. OSS_ENDPOINT also selects OSS for install-release.sh.
- Both take `latest --type gtrace --endpoint URL --x-token TOKEN --tag KEY=VALUE` with repeatable tags. There is no profile or variant. Avoid recording arguments in shell history or logs. The token can be visible to local process inspectors.
- Update with `latest --no-config` to leave the file untouched. To merge settings, omit --no-config and pass only the overrides. Choose --disable or --enable for the telemetry switch. Inspect with `orca plugin list --json`. The installer restarts only this worker after writing settings.
- Use the same installer with the archive or version followed by --uninstall. It retains configuration and pending data. Add --purge to remove those files too. Manual host removal is also possible with `orca plugin uninstall local.guance-gtrace --json`.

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

GTrace defaults to v1/write/otel-llm and v1/write/otel-metrics, X-Token from --x-token and To-Headless set to true. Path overrides are relative to the configured endpoint. Restart this plugin after manual edits. Configuration is private to the OS account and shared across Orca profiles in that HOME. Pending data uses current endpoint and headers on retry. Purge before switching tenants.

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
orca plugin types . --json
npm ci
npm run check
npm test
orca plugin test . --json
orca plugin check . --json
npm run package -- v0.1.0
(cd dist && sha256sum -c SHA256SUMS)
tmp=$(mktemp -d)
tar -xzf dist/orca-otel-plugin.tar.gz -C "$tmp"
orca plugin validate "$tmp/orca-otel-plugin/plugin" --json
orca plugin inspect "$tmp/orca-otel-plugin/plugin" --json
```

Inspect and load the packaged plugin directory. A checkout with node_modules contains symlinks that Orca rejects. For host smoke testing, use an isolated desktop, a loopback receiver and the packaged folder with plugin dev load, manual approval, plugin dev emit and plugin dev unload. Do not run synthetic events against a personal profile. Packaging creates versioned and generic archives, SHA-256 files, both shell installers and SHA256SUMS in dist/. No publication is performed.
