# Orca Telemetry

Orca Telemetry exports Orca Desktop pane activity over OTLP/HTTP. Look for
`orca.task.observation=present` to find [activity with a visible task](#task-observations).
Each confirmed activity produces one `invoke_agent` span and one duration measurement.

Keep Orca Desktop 1.4.299 or later running with **Settings > Plugins** turned on.
Use Node.js 24 and the matching Orca IDE CLI on your local machine.

### Upgrading from v0.1.2

The 0.1.3 plugin worker removes legacy Run polling and text capture. It ignores legacy
`workers` and `captureContent` settings. Pane activity is independent again.
For linked Worker spans in this local build, [start the coordinator observer](#local-coordinator-integration-for-ordinary-dispatches).

On activation the plugin clears queued legacy dispatch payloads,
including on disabled configurations. Pending legacy dispatch jobs cannot
be sent and expire under the seven-day retention policy. Ordinary pane jobs
retain their destination and retry state. Review the [new hooks](#approve-the-worker)
before [upgrading](#upgrade).

## Install

### GTrace

In Bash, set `GTRACE_ENDPOINT` to your GTrace HTTPS base URL. Run
`read -rsp 'GTrace token: ' GTRACE_TOKEN` and paste your token at the hidden
prompt. Keep shell tracing off. Local processes may see command arguments.

Run this in an empty directory if you trust the [release source](https://github.com/GuanceCloud/orca-otel-plugin/releases).
You can also [verify the installer manually](#verify-a-release) first.

```bash
curl -fsSL https://github.com/GuanceCloud/orca-otel-plugin/releases/latest/download/install-release.sh -o install-release.sh &&
  bash install-release.sh latest --type gtrace \
    --endpoint "$GTRACE_ENDPOINT" --x-token "$GTRACE_TOKEN"
```

The installer downloads the archive and checks its SHA-256 before extraction.
Keep `install-release.sh` for upgrades and removal.

### Native Windows Desktop

Use Windows PowerShell 5.1 or PowerShell 7, Node.js 24 and the matching
Windows Orca IDE CLI. Download `install-release.ps1`, `orca-otel-plugin.tar.gz`,
its `.sha256` file and `SHA256SUMS` from the [v0.1.3 release](https://github.com/GuanceCloud/orca-otel-plugin/releases/tag/v0.1.3).
The v0.1.0 archive predates Windows CLI support.

From that folder, verify the installer against a trusted copy of
`SHA256SUMS` with `Get-FileHash .\install-release.ps1 -Algorithm SHA256`.
Keep the archive and its matching `.sha256` together. A checksum from the
same server detects corruption but cannot authenticate the publisher.
Set `$env:GTRACE_ENDPOINT` to your HTTPS base URL and run the following
in a terminal. The token prompt hides input. Keep transcripts and tracing off.

```powershell
$token = Read-Host 'GTrace token' -AsSecureString
try {
    .\install-release.ps1 .\orca-otel-plugin.tar.gz --type gtrace `
        --endpoint $env:GTRACE_ENDPOINT `
        --x-token ([System.Net.NetworkCredential]::new('', $token).Password) `
        --tag env=prod --tag agent_name=orca
} finally {
    $token.Dispose()
}
```

Each script runs independently. For a Windows-capable release, replace the
local path with `latest` or its version, with or without the leading `v`.
`install-release.ps1` follows the GitHub mirror rules below. `install.ps1`
uses `OSS_ENDPOINT` or its default static server.
Both accept `--oss-endpoint URL` to override the download root. Trust the
mirror before use. The same [approval](#approve-the-worker) and exit codes
apply. Check `$LASTEXITCODE` after invoking the script.

```powershell
# Choose one operation and keep the local archive available.
.\install-release.ps1 .\orca-otel-plugin.tar.gz --no-config
.\install-release.ps1 .\orca-otel-plugin.tar.gz --disable
.\install-release.ps1 .\orca-otel-plugin.tar.gz --enable
.\install-release.ps1 .\orca-otel-plugin.tar.gz --uninstall
# Add --purge to --uninstall only to remove private configuration and activity state.
```

The installer and worker both use `%USERPROFILE%\.config\orca-otel-plugin`.
Use the same Windows account for both and restrict access to that directory.
The private JSON file contains the token in plaintext. The installer looks for
`orca.exe` then `orca.cmd` in each PATH directory. For a custom installation
set `$env:ORCA_CLI_COMMAND` to the full trusted CLI path, such as
`'D:\Apps\Orca Desktop\resources\bin\orca.exe'`. Use the CLI in
`resources\bin`, not the desktop executable. Spaces require no extra quotes
inside the variable.

### Approve the worker

When Orca requests approval in an interactive terminal, review the version,
local source folder, access and fingerprint before answering `[y/N]`.
The trusted worker runs with your OS account's privileges. It uses
`agent:read` for agent status changes and workspace snapshots. This build
also registers `agent.launch.before` and `agent.prompt.before`. Orca passes
sensitive command, environment and prompt data to these hooks. The handlers
ignore those fields and continue without modifying or blocking requests.
Only approve a source you trust.

Enter `y` or `yes` to retry the same install once with that fingerprint.
The installer checks that the staged folder and its resolved path identify
the same directory. A linked profile or configuration folder can cause Orca
to report the resolved path. The installer reuses the verified files.
Press Enter to decline. Declining, closing input or interrupting the prompt
leaves your settings unchanged.
If the fingerprint changes, stop and review the new request.

With redirected input or output, the installer does not prompt. Exit code
**3** means approval is still required. After reviewing a verified request,
you can append `--approve FINGERPRINT` to the original installer arguments,
using the exact value shown. An explicit approval never triggers a prompt.
If the request cannot be verified, check the plugin in Orca.

The archive contains the approval logic. Older archives such as v0.1.0
require the manual `--approve` step even with a newer download script.

Run `unset GTRACE_TOKEN` when finished. Changes to files or permissions can
require a new review.

### Check status

```bash
orca-ide plugin list --json
```

On macOS, use `orca plugin list --json`. Look for **Orca Telemetry** with
status `idle` or `running`. To confirm delivery, check for both [signals](#signals)
at the receiver after a pane finishes work.

## Upgrade

From the directory containing the installer, update without changing any settings.

```bash
bash install-release.sh latest --no-config
```

If Orca requests approval, [review the new request](#approve-the-worker).
Keep `--no-config` when approving an upgrade manually.

## Uninstall

Keep Orca Desktop running. The installer downloads and verifies the package
even for removal.

```bash
bash install-release.sh --uninstall
```

This keeps settings and queued data. To delete both, use
`bash install-release.sh --uninstall --purge` instead.
[Review retained data](#retained-data) before switching tenants.

## Release options

### Pin a version

Replace `latest` in the installer arguments with a version. For example, to
install v0.1.3 with existing settings, run `bash install-release.sh v0.1.3 --no-config`.

### Verify a release

For a manual check, download `install-release.sh`,
`orca-otel-plugin-v0.1.3.tar.gz` and its `.sha256` file from
[v0.1.3](https://github.com/GuanceCloud/orca-otel-plugin/releases/tag/v0.1.3)
into an empty directory. Before running the script, compare all three hashes
with an independently trusted copy of `SHA256SUMS`. Checksums from the same
server detect corruption but cannot authenticate the source.

```bash
sha256sum install-release.sh orca-otel-plugin-v0.1.3.tar.gz{,.sha256}
```

On macOS, substitute `shasum -a 256` for `sha256sum`.

### Local archive

Keep the matching `.sha256` beside the archive. With the GTrace variables set,
run the following command to skip downloads. The same [approval procedure](#approve-the-worker) applies.

```bash
bash install-release.sh ./orca-otel-plugin-v0.1.3.tar.gz --type gtrace \
  --endpoint "$GTRACE_ENDPOINT" --x-token "$GTRACE_TOKEN"
```

### Mirrors

To update from a trusted static mirror, set `STATIC_BASE` to its root.

```bash
bash install-release.sh v0.1.3 --oss-endpoint "${STATIC_BASE:?Set the mirror root}" --no-config
```

The released `install-release.sh` uses `ORCA_OTEL_GITHUB_RELEASE_BASE`, then
`OSS_ENDPOINT`, then GitHub. The released `install.sh` uses `OSS_ENDPOINT` or its
default static server. For both, `--oss-endpoint` overrides these settings.
Static assets live under `<root>/agent_plugins/orca-otel-plugin/`. GitHub roots
ending in `/releases` or `/releases/latest/download` follow the requested version.
A URL ending in `/releases/download/TAG` stays pinned.

Leave both variables unset to use GitHub defaults.

## Configuration

The worker reads only `~/.config/orca-otel-plugin/gtrace.json` for settings.
Orca profiles sharing a home directory share this file. Keep it private.
A missing file, invalid JSON, invalid endpoint or any value other than
`enabled: true` prevents collection. This build never captures content.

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
`bash install-release.sh latest --no-config`.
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

After manual edits, run `orca-ide plugin restart local.guance-gtrace`. On macOS, use
`orca` in place of `orca-ide`. The next event starts the worker with the new settings.

### Change settings

Omit `--no-config` to merge changes while preserving other settings and unknown
keys. For example, to update and add two tags, run the following command.

```bash
bash install-release.sh latest --tag env=prod --tag agent_name=orca
```

## Retained data

Orca manages the installed copy and registry. The installer refuses ambiguous
or development entries. Uninstalling with or without `--purge` removes staged `source-<hash>` directories
and only the installer-managed files (`orca-otel`, `orca-otel.cmd`, `orca-otel.mjs`,
`cli.mjs`, `.orca-otel-managed.json`, and `bin/src/`) under
`~/.config/orca-otel-plugin/bin/`, preserving any unrelated files in `bin/`.
The installer refuses symlinks and unmanaged conflicting files in `bin/`.
`--purge` also deletes `launcher-path`, `gtrace.json`, `activity.sqlite` and its `-wal`, `-shm`
and `-journal` files. Other files and downloaded assets remain.

**Purge before switching tenants.** Reinstalling with retained settings can
resume pending uploads. The queue is scoped by the local `queueId`, destination
URLs and headers. The installer rotates the ID when changing the endpoint or
token. Changing tags alone preserves the queue. Restoring old settings can
reactivate pending uploads until pruning after seven days. In-flight requests may
still complete at the original destination.

## Troubleshooting

The Unix release installer needs Bash, curl, tar and either `sha256sum` or `shasum`.
Linux x64 has been tested with Orca Desktop. Only CLI lookup has been simulated
for macOS. Desktop installation on macOS and ARM64 remains unverified.
Orca has [Windows worker support](https://github.com/stablyai/orca/blob/7ed91dcfafe5287ea6f325595ee3ee5b905fdf8a/src/main/plugins/workers/parent-process/plugin-worker-env.ts),
a [native CLI launcher](https://github.com/stablyai/orca/blob/7ed91dcfafe5287ea6f325595ee3ee5b905fdf8a/resources/win32/bin/orca.cmd)
and a shared [worker event API](https://github.com/stablyai/orca/blob/7ed91dcfafe5287ea6f325595ee3ee5b905fdf8a/docs/reference/plugin-host-api.md#events).
The Windows CI job tests both PowerShell installers with local CLI stubs.
Installation with Orca Desktop, console approval and live activity delivery
still require a separate Windows smoke test.
Remote hosts and headless servers are unsupported.

Use `orca-ide` on Linux and `orca` on macOS. On Linux, `/usr/bin/orca` is a
screen reader. The installer rejects that executable and its symlinks. If needed, export
`ORCA_CLI_COMMAND` as a single trusted executable path or command name without
arguments. An invalid override stops installation.

Check `result.plugins` for the key `local.guance-gtrace`.

| Host status                         | What to check                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `idle` or `running`                 | The plugin is enabled. An idle worker can start on the next event.                                                  |
| `pending` or `needsReconsent: true` | Review the current approval request.                                                                                |
| `disabled`                          | Run `orca-ide plugin enable local.guance-gtrace` and follow the approval prompt, even if `needsReconsent` is false. |
| `errored` or `invalid`              | Check the plugin details in Orca and verify the installed files and host version.                                   |

If delivery stops, check that `enabled` is true in the private configuration.

### Delivery logs

Orca manages recent plugin logs. The plugin writes no separate `.log` file.
`activity.sqlite` stores the delivery queue.

Run the command for your platform. Append `--json` for JSON output.

```bash
# Linux
orca-ide plugin logs local.guance-gtrace

# macOS
orca plugin logs local.guance-gtrace
```

Look for `Startup: ready`. If configuration is unavailable
or disabled, or storage cannot open, fix it and restart the worker. A change
to the queue ID, destination or headers pauses the running worker until you
restore the original settings or restart with the new configuration.

Example worker output for two activities during a receiver outage:

```text
[orca-otel-plugin] INFO agent=orca_lr Startup: ready version=0.1.3
[orca-otel-plugin] INFO agent=orca_lr Coverage: pane_activity, task snapshots only
[orca-otel-plugin] WARN agent=orca_lr activity=d20195f6680f executor=codex metrics failed HTTP 503 retry=1/3 delay_ms=1000
[orca-otel-plugin] WARN agent=orca_lr activity=45e8a78e8c61 executor=unknown metrics failed HTTP 503 retry=1/3 delay_ms=1000
```

- Set a distinct, non-secret `resourceAttributes.agent_name` for each instance
  and restart after changing it. The log label defaults to `orca`. Use 1–32
  ASCII characters starting with a letter, followed by letters, digits,
  periods, underscores or hyphens. Unsafe or credential-like labels and
  unavailable configurations produce `agent=unknown`.
- Match `activity` against the first 12 hexadecimal characters of the span's
  `orca.activity.id`. Both signals and their retries share this prefix.
  No new metric dimensions are added.
- `executor` is the allowlisted agent observed on a matching pane. Use
  [task observations](#task-observations) on the trace to check task visibility.
- `traces accepted` and `metrics accepted` indicate HTTP acceptance only.
  Verify both signals in the destination to confirm ingestion. Empty 2xx
  responses and valid OTLP acknowledgements are supported. Unexpected bodies
  such as HTML, malformed responses and bodies over 64 KiB count as failures.
- Each activity has independent trace and metric jobs. For example,
  `metrics failed HTTP 503 retry=1/3 delay_ms=1000` schedules the first
  metric retry. Delays are 1, 2 and 4 seconds before eligibility. The worker
  polls every two seconds. Failure counts survive restarts and upgrades.
- `recovered` means a retry was accepted. The fourth failure produces
  `dropped` and removes only that job. Older jobs already at the limit are
  discarded without another request. A lost acknowledgement can still cause
  duplicate delivery.
- Each request contains one span or one data point. A positive OTLP
  `partial_success` rejection count drops that item immediately. A warning
  with zero rejections counts as accepted. Neither response is retried.
- The worker logs up to 256 distinct lines per minute. Identical lines
  and overflow contribute to one `additional=` count at rollover or shutdown.
  This summary has no activity attribution. Logs omit addresses, headers,
  payloads and raw event identifiers.

## Task observations

The runtime uses Orca's public plugin API. It never launches a CLI, reads
inboxes, searches Runs or opens Orca's private storage. Installation and
manual status checks still use the CLI.

```mermaid
flowchart TD
  H["Terminal launch or prompt hook"] --> I["One-use terminal hint"]
  H --> C["Continue unchanged"]
  W["Working status"] --> A["Open or resume pane window"]
  I -.-> A
  A --> S{"Scoped snapshot available?"}
  S -->|Yes| M["Match terminal, state, timestamp and session evidence"]
  S -->|No| U["Unknown observation"]
  M --> R["Refresh once if still working"]
  R --> D{"Confirmed done with a start?"}
  U --> D
  D -->|Yes| Q["Freeze pane attributes in local queue"]
  D -->|No| X["Skip unconfirmed activity"]
  Q --> T["Trace with observations"]
  Q --> G["Duration metric"]
```

On Host API 1.10+ in the 1.x series the plugin requests `agents.list` for the
event's `workspaceListId` at each new working state. It never queries the
focused workspace as a fallback. It requires one matching terminal, identical
state and state start time, and no conflicting session IDs. It reads no titles.
Each request has a 100 ms deadline and occupies one of eight slots until
settled. The plugin schedules one refresh after 1.1 seconds for up to 256
working panes. Responses for a closed or changed state are discarded.
A confirmed completion can supply a missing executor only.

| Trace field             | Interpretation                                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orca.task.observation` | `present` means the matching row contained a task object. `absent_at_snapshot` requires explicit null. Missing evidence or disagreement yields `unknown`. |
| `orca.executor`         | `codex`, `antigravity` or `unknown`. Conflicting observations stay unknown.                                                                               |
| `orca.input.kind`       | Optional `driving`, `orchestration` or `launch` from a terminal prompt attempt.                                                                           |
| `orca.launch.observed`  | Optional `true` when a terminal launch attempt was observed.                                                                                              |

The plugin can associate one unambiguous hint with a new window on the
same terminal within five seconds. A hook does not establish acceptance.
Manual typing, restored launches and structured Bot or Worker requests
can bypass these hooks. A missing hint leaves the field unset.

Task projections can be cached, stale or absent for brief assignments.
A positive observation can help locate a Worker activity. It does not
establish a Worker role, dispatch count, parent, actual input or final reply.
No Run selection or CLI path is needed. No history is replayed after inactivity.

## Pane signals

`agent.status.changed` supplies the `working` and `done` boundaries.
The same pane can host multiple activities. Chat, Bot and Worker status
events share a schema. The plugin collects no transcripts, tool calls,
model calls or token counts.

Filter on `orca.layer=orchestration` and `agent_runtime=orca`. The `invoke_agent` root represents pane activity, tagged `orca.scope=pane_activity`. It has no parent or execution children. Do not add this workflow to execution-layer request totals. `gen_ai.workflow.duration` is a DELTA histogram in seconds derived from the same interval. Its point attributes are `orca.scope`, `final_status` and `status`. The trace-only `orca.activity.id` is a SHA-256 fingerprint, independent of any session or turn ID.

| Host outcome                    | final_status | Span status | Metric status |
| ------------------------------- | ------------ | ----------- | ------------- |
| success                         | completed    | ok          | completed     |
| failure                         | completed    | error       | error         |
| cancellation, interruption      | cancelled    | error       | error         |
| absent, unconfirmed, superseded | omitted      | omitted     | omitted       |

Failures and cancellations carry bounded `error.type` values. Waiting and blocked time is included. Missing starts, stale events and unconfirmed finishes can cause undercounting. Missed transitions can merge activity on a reused pane. See [evidence and limitations](docs/product-research.md).

## Coordinator dispatch telemetry

The installer also places a local coordinator entrypoint at
`~/.config/orca-otel-plugin/bin/orca-otel` (`%USERPROFILE%\.config\orca-otel-plugin\bin\orca-otel.cmd`
on Windows) without modifying your shell profile, Orca binaries, or host
settings. It integrates directly into coordinator workflows without requiring
manual `run-create` binding or copying `runId`, `taskId`, or `dispatchId` by hand.

### Local coordinator integration for ordinary dispatches

This local build keeps the 0.1.3 version and the existing approval model.
Use the archive from this checkout's `dist`, verified against its own
`SHA256SUMS`. The public 0.1.3 archive lacks the observer. With an existing
isolated configuration, install from that directory using
`bash install-release.sh ./orca-otel-plugin-v0.1.3.tar.gz --no-config`.
Review the fingerprint and approve explicitly as described above.

Add the following line once to the **local coordinator's startup and resume
workflow**. Run it inside the coordinator, with its injected caller identity
and the matching Orca launcher. Leave ordinary dispatch commands unchanged.

```bash
"$HOME/.config/orca-otel-plugin/bin/orca-otel" ensure
```

For a coordinator that follows written instructions, use this text.

> At coordinator startup and resume, run `"$HOME/.config/orca-otel-plugin/bin/orca-otel" ensure` once. Continue with ordinary Orca commands even if telemetry is unavailable.

`ensure` and `observe --background` share a single observer per caller and
destination. After `{"ready":true}`, dispatch immediately. This confirms a
durable activation time and a live local observer. It does not wait for a
bound Run, a CLI read or network delivery. Startup confirmation waits up
to five seconds. The observer has no six-hour cutoff. A supervisor restarts
a crashed observer with backoff. Repeating `ensure` also recovers a dead or
expired observer after a restart. A system reboot or loss of the supervisor
requires the startup or resume step again. Use `observe` in the foreground
if your workflow already supervises the process.

Use `orca-otel observe --stop` from the same coordinator at shutdown to
retire the local observer. Its next heartbeat detects the stop within about
three seconds. Disabling collection or changing destinations also retires it.
Run `ensure` after reconfiguration. Without a shutdown step, an idle observer
can continue checking for the caller's bound Run every 30 seconds.

The installer leaves coordinator instructions, shell and host settings
unchanged. Orca 1.4.299 has no public coordinator startup callback. Its
`coordinator-start` command is retired, and `agent hooks` manages status
hooks. A pane session ID is a resume identifier. Installation alone cannot
activate this path. No `workers` setting, Run ID, operation commands, JSON
launch mode or manual settlement is needed.

**First activation and recovery.** The first observer command for this
destination and caller stores its activation time before querying Orca.
Already completed tasks are skipped unless the exact dispatch is pending
under an existing binding. A whole-second timestamp overlapping activation
is retained because the host cannot order those events within the second.
This can include a task completed less than a second before startup.
In-flight tasks and completions during downtime remain eligible. Restarts
and Run changes preserve the boundary. A fresh queue, endpoint, header set
or caller gets a new boundary.

The observer uses local `run-current`, then only `task-list --run <bound-id>
--brief --full --json`. It checks the latest `dispatch-show --task` against
the injected creator session or terminal, Run, Task and top-level depth.
It verifies a supervised local `worker-show --dispatch` and both dispatch
timestamps. Full JSON responses can contain unrelated fields. Only
metadata participates in observation. No inbox, global inventory,
remote workers, nested dispatches or provider data are used. The latest
dispatch for a task is the only one discoverable by this method. Removed
records, missing local or creator evidence, tasks completed over seven days
ago, invalid durations and missing terminal timestamps cannot be recovered.
A previous Run must still be bound to resume verification after restart.

Each read has a ten-second deadline and a 4 MiB output limit. At most two
lookups run concurrently. Each pass checks up to twelve candidates,
alternating newest and least recently checked. A proven different creator,
nested dispatch or remote worker is skipped on subsequent passes for the
same caller and task projection. Changes to status, dispatch ID or terminal
timestamp allow another check. Missing evidence stays retryable. Passes
wait at least five seconds. Pending verification uses a durable hash,
a one-minute lease and exponential backoff capped at one minute. Only the
original destination can resume it. Restarting the observer rediscovers
lookup IDs through the same scope. Trace and metric delivery use the
existing independent queues and retry limits. Native dispatch and message
delivery never wait on this process.

#### Controlled acceptance

Use a disposable local coordinator with a loopback configuration and
the matching Orca CLI. Start the observer above and use the normal
coordinator entry point, for example with a synthetic task in a test workspace.

```bash
otel="$HOME/.config/orca-otel-plugin/bin/orca-otel"
"$otel" ensure
orca orchestration worker-start --spec "Report a synthetic success" --worktree current --agent codex
"$otel" status --json
```

After Orca accepts completion, allow time for the next pass and CLI reads.
For a verified Codex launch, inspect the OTLP child name
`worker (codex)` and filter on `orca.scope=worker_dispatch`
and `orca.executor=codex`. The root stays `invoke_agent`. Both spans retain
`gen_ai.operation.name=invoke_agent` and the same Orca Resource, including
`agent_runtime=orca`. The plugin uses a custom child span name. A viewer
may display an operation label instead of the raw OTLP span name.

Only `result.worker.startOptions.launch.effective.agent` on a matched
worker receipt supplies executor evidence. The allowlist is `codex` and
`antigravity`. The latter produces `worker (antigravity)`.
Requests, defaults, provider models and pane observations
cannot fill this field. Conflicting or unsupported evidence, old queued
jobs and dispatches without evidence use `worker (unknown)`
and `orca.executor=unknown`. The first settlement freezes the value across
retries. Metrics retain their existing dimensions. Restart an older observer
with `observe --stop` followed by `ensure` when upgrading the coordinator.

Look for one `coordinator_operation` root with
`orca.timing.basis=task_creation_to_completion` and one
`worker_dispatch` child per verified single-dispatch task. Compare the
root timestamps with Task `created_at` and `completed_at`, and the child
with Dispatch `dispatchedAt` and `completedAt`. Check identical trace IDs,
the root span ID as the child's parent, and two scope-specific duration
points. Separate `pane_activity` traces remain independent. Do not sum
these scopes as requests. `"$otel" observe --once` is a diagnostic pass
that prints only `bound` and the newly verified count. Replaying a settled task
must produce no new signals. In `status --json`, `observer` reports
`ready`, `starting` or `inactive`. The `pendingVerification` count includes
candidates awaiting evidence. A zero count alone does not demonstrate delivery.

### Explicit operation workflow


Use the installed command and keep the returned operation ID. In these examples
`$caller` is the Orca session handle and `$op` is the `opId` from the first command.
Use a disposable profile and a loopback receiver when testing.

```bash
otel="$HOME/.config/orca-otel-plugin/bin/orca-otel"
"$otel" op-start --json
"$otel" worker-start --op "$op" --from "$caller" --environment local --spec "Task brief" --worktree current --agent codex --json
"$otel" check --terminal "$caller" --environment local --json
"$otel" op-end --op "$op" --json
"$otel" status --json
```

**Wrapped commands.** Use `--json` for automatic telemetry with `worker-start`,
`check`, `worker-stop` and `worker-abandon`. Native text has no stable correlation
contract. Text mode passes through without binding or settlement. The wrapper
preserves stdout, stderr and the native exit code. Telemetry warnings go to
stderr. Neither dispatch nor consuming check is repeated for telemetry.
Wrapper options accept separate or equals values before `--`. Native values and
the tail starting at `--` pass through unchanged. The wrapper forwards
`--retry-request` without consuming an adjacent option. Orca 1.4.299 documents
`--retry-request <id>` and validates the ID itself.

**Operation selection.** Use explicit `--op` with concurrent or shared callers.
A single isolated operation can be selected implicitly by agent session or
terminal handle. Overlapping starts disable implicit selection for those
operations. A missing identity requires explicit selection. Dispatch reserves
the selected operation before invoking Orca. Even `op-end --allow-pending`
rejects an in-flight start. Retry the close after the start returns.
A successful JSON receipt requires consistent run, task and dispatch IDs.
An exit-zero `ok=true` receipt with `state=outcome_unknown`,
`stage=turn_start_unobserved` and no failed stage stays pending. It proves
neither success nor failure. Do not dispatch it again.

**Settlement.** Concise check messages can omit the run ID. For a bound
pending dispatch, a worker completion or escalation triggers a targeted
`worker-show --dispatch <id> --full --json` on the same environment.
Only a matching run, task and dispatch with a confirmed terminal state and
valid `dispatch.completedAt` can settle. A lost worker alone is inconclusive.
The wrapper retries a failed read once. The running observer can recover a
pending receipt in the same local Run. Direct reconciliation remains available. Omit `--op` on check for a mixed batch.
A supplied `--op` limits telemetry to one operation, while Orca still delivers
its normal batch.

```bash
"$otel" worker-settle --dispatch "$dispatch" --from-show --environment local --op "$op" --json
"$otel" worker-settle --receipt receipt.json --op "$op" --json
"$otel" worker-settle --run "$run" --task "$task" --dispatch "$dispatch" --outcome succeeded --op "$op" --json
```

Choose one settlement path. Manual outcomes include `succeeded`, `failed`,
`cancelled`, `stopped`, `abandoned` and `exited`. Use epoch milliseconds for
`--dispatched-at` on start and `--at` on manual settlement or operation
boundaries. For check and show, `--at` must agree with the authoritative time.
Manual settlement without a timestamp uses the first local observation.
Replays reuse that timestamp and reject conflicting outcomes, sources or
explicit times. Each new settlement enqueues traces and metrics independently.
Use `flush --json` to retry due jobs.

**Closing.** By default, pending children prevent close. With
`op-end --allow-pending`, the root ends at the coordinator's close time and
accepts no new dispatches. Existing children may finish later and retain
their own true end times, even beyond the root. Late settlement neither
rewrites nor resends the root. Reconcile within the seven-day local retention
period. Disabled or absent configuration leaves native commands uninstrumented.
Delivery diagnostics use an allowlisted source (`pane_activity`,
`coordinator_operation` or `worker_dispatch`) and anonymous activity hashes.

### Semantics and privacy

- **Coordinator root (`orca.scope=coordinator_operation`)**: independent `invoke_agent` root span and `gen_ai.workflow.duration` DELTA histogram in seconds, carrying `orca.operation.id`, `orca.outcome`, `status`, and `final_status`.
- **Child dispatch (`orca.scope=worker_dispatch`)**: child `worker (<executor>)` span parented to its `coordinator_operation` (`traceId` shared, `parentSpanId` set) and `gen_ai.workflow.duration` DELTA histogram with `orca.scope=worker_dispatch`. Carries `orca.timing.basis=dispatch_to_settlement` and `orca.settlement.source` (`worker_done`, `worker_stop`, `worker_abandon`, `escalation`, or `termination`), plus hashed `orca.operation.id`, `orca.run.id`, `orca.task.id`, and `orca.dispatch.id`.
- **Timing boundary**: represents coordinator dispatch-to-settlement wall time, not internal agent/model execution time. Errors use bounded `error.type=orca.<reason>` values.
- **No content, global scans, or plaintext identifiers**: task specs, reply bodies, commands, environment variables, credentials, and raw `runId`, `taskId`, `dispatchId`, or session identifiers are never persisted to SQLite, logged, or exported. The entrypoint never scans `worker-list`, `task-list`, or inboxes globally; `--from-show` queries only the explicitly bound dispatch. All coordinator correlation IDs are SHA-256 hashed at the boundary and scoped by `queueId`, endpoint, and headers.

## Development

Start with an empty environment, a disposable home directory, separate XDG and Orca data directories and no inherited credentials. Node 24 runs TypeScript tests directly. The only npm dependencies are development dependencies. The installer tests require `sha256sum` and Python 3.9+ for pseudo-terminal checks. Obtain Orca types from the target host.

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
npm run package -- v0.1.3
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

### Windows installer regression

Build `dist` first and verify `SHA256SUMS` as above. With Node 24, run the
following from the repository root on a disposable Windows machine. The
test creates a temporary profile, a loopback mirror and a local CLI stub.
The workflow packages on Ubuntu with Bash and GNU tar, then passes the
same verified `dist` to both Windows jobs. Neither packaging nor this test
requires npm dependencies. Each shell runs both an executable and a batch
stub under a profile with a directory junction. Short names are exercised
when available. The test requires no running desktop. On Linux use
`TEST_POWERSHELL=pwsh node --test tests/windows-installer.cjs`.

```powershell
$env:TEST_POWERSHELL = 'powershell.exe'
node --test tests/windows-installer.cjs
$env:TEST_POWERSHELL = 'pwsh.exe'
node --test tests/windows-installer.cjs
```

For a native console smoke test, use an isolated Windows account and disposable
Orca Desktop profile with a loopback collector and synthetic token. Verify
Enter declines with exit 3 and no new configuration. Review the fingerprint
before testing a single affirmative retry. Confirm an enabled plugin and
both signals for a synthetic working-to-done interval. Repeat with the native
launcher and its bundled `.cmd` shim, then uninstall and purge the test data.
